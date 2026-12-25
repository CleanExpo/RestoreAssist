/**
 * RA-8029: a business that cancels an add-on and buys it again has two Stripe
 * subscriptions for one entitlement row. Nothing that happens to the older one
 * may switch off, or take the row from, the one being paid for.
 *
 * The database double holds one row and evaluates whatever Prisma filter the
 * code sends (null never equals a value, as in SQL), so it knows none of the
 * rules under test. addon-older-subscription.integration.test.ts runs the same
 * paths on a real Postgres.
 */
import { Prisma } from "@prisma/client";
import type Stripe from "stripe";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = {
  workspaceId: string;
  sku: string;
  active: boolean;
  seats?: number | null;
  stripeSubscriptionId: string | null;
  stripePriceId: string | null;
};
type Filter = Record<string, unknown>;

const db = vi.hoisted(() => ({
  row: null as Row | null,
  /** `active` after every write, so a switch-off that is later undone still shows. */
  history: [] as boolean[],
  featureEntitlement: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
    create: vi.fn(),
    updateMany: vi.fn(),
  },
}));
const stripeApi = vi.hoisted(() => ({
  subscriptions: { retrieve: vi.fn(), list: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/stripe", () => ({ stripe: stripeApi }));

import {
  applyRecurringAddonSubscription,
  fulfillRecurringAddonFromSession,
  syncRecurringAddonsFromStripe,
} from "../fulfill-recurring-addon";
import { COMPLIMENTARY_PRICE_ID } from "../founding-trial-grant";
import { TRIAL_SEAT_PRICE_ID } from "../technician-seats";

function matches(row: Row, filter: Filter): boolean {
  return Object.entries(filter).every(([key, want]) => {
    if (want === undefined) return true;
    if (key === "OR") return (want as Filter[]).some((f) => matches(row, f));
    if (key === "AND")
      return (Array.isArray(want) ? want : [want]).every((f: Filter) =>
        matches(row, f),
      );
    if (key === "NOT") {
      const inner = want as Filter;
      const touchesNull = Object.keys(inner).some(
        (k) => row[k as keyof Row] === null,
      );
      return !touchesNull && !matches(row, inner);
    }
    if (key === "workspaceId_sku") return matches(row, want as Filter);
    if (!(key in row))
      throw new Error(`the double does not know the filter "${key}"`);
    const have = row[key as keyof Row];
    if (want === null || typeof want !== "object") return have === want;
    const { notIn, ...rest } = want as { notIn?: unknown[] };
    if (!notIn || Object.keys(rest).length > 0)
      throw new Error(`the double does not know ${JSON.stringify(want)}`);
    return have !== null && !notIn.includes(have);
  });
}

function put(next: Partial<Row>) {
  const defined = Object.fromEntries(
    Object.entries(next).filter(([, v]) => v !== undefined),
  );
  db.row = { ...(db.row as Row), ...defined };
  db.history.push(db.row.active);
}

function insert(data: Row) {
  if (db.row)
    throw new Prisma.PrismaClientKnownRequestError("unique", {
      code: "P2002",
      clientVersion: "test",
    });
  db.row = data;
  db.history.push(data.active);
}

const PACKS = {
  BOOKKEEPING: "bookkeeping_addon",
  TECHNICIAN_SEATS: "technician_seats_addon",
} as const;
type Sku = keyof typeof PACKS;

const sub = (
  id: string,
  status: Stripe.Subscription.Status,
  created: number,
  sku: Sku = "BOOKKEEPING",
) =>
  ({
    id,
    status,
    created,
    customer: "cus_1",
    metadata: { type: PACKS[sku], sku, workspaceId: "ws" },
    items: { data: [{ price: { id: "price_addon" }, quantity: 1 }] },
  }) as unknown as Stripe.Subscription;

const rowOn = (id: string | null, over: Partial<Row> = {}): Row => ({
  workspaceId: "ws",
  sku: "BOOKKEEPING",
  active: true,
  seats: null,
  stripeSubscriptionId: id,
  stripePriceId: "price_addon",
  ...over,
});

/** What Stripe answers when asked for a subscription now. */
const stripeHolds = (...subs: Stripe.Subscription[]) =>
  stripeApi.subscriptions.retrieve.mockImplementation(async (id: string) => {
    const found = subs.find((s) => s.id === id);
    if (!found)
      throw Object.assign(new Error("No such subscription"), {
        code: "resource_missing",
      });
    return found;
  });

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  db.row = null;
  db.history = [];
  const fe = db.featureEntitlement;
  fe.findUnique.mockImplementation(async () => db.row && { ...db.row });
  fe.updateMany.mockImplementation(
    async (a: { where: Filter; data: Partial<Row> }) => {
      if (!db.row || !matches(db.row, a.where)) return { count: 0 };
      put(a.data);
      return { count: 1 };
    },
  );
  fe.create.mockImplementation(async (a: { data: Row }) => insert(a.data));
  // Prisma: update when the whole filter matches, otherwise insert.
  fe.upsert.mockImplementation(
    async (a: { where: Filter; update: Partial<Row>; create: Row }) => {
      if (db.row && matches(db.row, a.where)) put(a.update);
      else insert(a.create);
    },
  );
  stripeHolds();
});

describe("Check subscription (sync) with a cancelled and a paid subscription", () => {
  const paid = sub("sub_new", "active", 200);
  const old = sub("sub_old", "canceled", 100);

  it.each([
    ["newest first, as Stripe lists them", [paid, old]],
    ["oldest first", [old, paid]],
  ])(
    "never switches the paid add-on off, even for a moment: %s",
    async (_, data) => {
      db.row = rowOn("sub_new");
      stripeApi.subscriptions.list.mockResolvedValue({ data });
      await syncRecurringAddonsFromStripe("cus_1");
      expect(db.row).toMatchObject({
        active: true,
        stripeSubscriptionId: "sub_new",
      });
      expect(db.history).not.toContain(false);
    },
  );

  it("switches on a paid add-on whose webhook was missed", async () => {
    db.row = rowOn("sub_old", { active: false });
    stripeApi.subscriptions.list.mockResolvedValue({ data: [paid, old] });
    await syncRecurringAddonsFromStripe("cus_1");
    expect(db.row).toMatchObject({
      active: true,
      stripeSubscriptionId: "sub_new",
    });
  });
});

describe("a late event for the older subscription", () => {
  it.each([
    "canceled",
    "past_due",
    "unpaid",
    "incomplete_expired",
    "paused",
  ] as const)(
    "that reads %s does not switch off the newer one",
    async (status) => {
      db.row = rowOn("sub_new");
      expect(
        await applyRecurringAddonSubscription(sub("sub_old", status, 100)),
      ).toBe(true);
      expect(db.row).toEqual(rowOn("sub_new"));
      expect(db.history).toEqual([]);
    },
  );

  it.each(["BOOKKEEPING", "TECHNICIAN_SEATS"] as const)(
    "that reads active does not take %s, so its cancellation cannot end it",
    async (sku) => {
      const row = rowOn("sub_new", {
        sku,
        seats: sku === "TECHNICIAN_SEATS" ? 3 : null,
      });
      db.row = { ...row };
      stripeHolds(sub("sub_new", "active", 200, sku));
      await applyRecurringAddonSubscription(sub("sub_old", "active", 100, sku));
      await applyRecurringAddonSubscription(
        sub("sub_old", "canceled", 100, sku),
      );
      expect(db.row).toEqual(row);
      expect(db.history).toEqual([]);
    },
  );

  it("does not take the row through a replayed checkout session", async () => {
    db.row = rowOn("sub_new");
    stripeHolds(sub("sub_new", "active", 200), sub("sub_old", "active", 100));
    await fulfillRecurringAddonFromSession({
      metadata: {
        type: "addon_subscription",
        sku: "BOOKKEEPING",
        workspaceId: "ws",
      },
      subscription: "sub_old",
    } as unknown as Stripe.Checkout.Session);
    expect(db.row).toEqual(rowOn("sub_new"));
  });

  it("counts a newer add-on that is trialing as running", async () => {
    db.row = rowOn("sub_new");
    stripeHolds(sub("sub_new", "trialing", 200));
    await applyRecurringAddonSubscription(sub("sub_old", "active", 100));
    expect(db.row).toEqual(rowOn("sub_new"));
  });
});

describe("a paid subscription still takes the row", () => {
  it.each([
    ["an older one that is still running", [sub("sub_old", "active", 100)]],
    [
      "an older one that ended and whose event was missed",
      [sub("sub_old", "canceled", 100)],
    ],
    ["one Stripe no longer has", []],
  ])("from %s", async (_, held) => {
    db.row = rowOn("sub_old");
    stripeHolds(...held);
    await applyRecurringAddonSubscription(sub("sub_new", "active", 200));
    expect(db.row).toMatchObject({
      active: true,
      stripeSubscriptionId: "sub_new",
    });
    expect(db.history).toEqual([true]);
  });

  it("from a newer one that has ended", async () => {
    db.row = rowOn("sub_newer");
    stripeHolds(sub("sub_newer", "canceled", 300));
    await applyRecurringAddonSubscription(sub("sub_paid", "active", 200));
    expect(db.row).toMatchObject({
      active: true,
      stripeSubscriptionId: "sub_paid",
    });
  });

  it("after a cancellation, and from the free trial seat, without asking Stripe", async () => {
    db.row = rowOn("sub_old", { active: false });
    await applyRecurringAddonSubscription(sub("sub_new", "active", 200));
    expect(db.row).toMatchObject({
      active: true,
      stripeSubscriptionId: "sub_new",
    });

    db.row = rowOn(null, {
      sku: "TECHNICIAN_SEATS",
      active: false,
      stripePriceId: TRIAL_SEAT_PRICE_ID,
    });
    await applyRecurringAddonSubscription(
      sub("sub_seat", "active", 200, "TECHNICIAN_SEATS"),
    );
    expect(db.row).toMatchObject({
      active: true,
      stripeSubscriptionId: "sub_seat",
    });
    expect(stripeApi.subscriptions.retrieve).not.toHaveBeenCalled();
  });
});

describe("when the answer is not settled", () => {
  it("writes nothing and fails, so Stripe delivers again, when Stripe cannot be read", async () => {
    db.row = rowOn("sub_new");
    stripeApi.subscriptions.retrieve.mockRejectedValue(new Error("timeout"));
    await expect(
      applyRecurringAddonSubscription(sub("sub_old", "active", 100)),
    ).rejects.toThrow("timeout");
    expect(db.row).toEqual(rowOn("sub_new"));
    expect(db.history).toEqual([]);
  });

  it("decides again when a newer purchase lands while Stripe is being read", async () => {
    db.row = rowOn("sub_dead");
    stripeApi.subscriptions.retrieve.mockImplementation(async (id: string) => {
      if (id === "sub_dead") {
        db.row = rowOn("sub_newest");
        return sub("sub_dead", "canceled", 50);
      }
      return sub("sub_newest", "active", 300);
    });
    await applyRecurringAddonSubscription(sub("sub_old", "active", 100));
    expect(db.row).toEqual(rowOn("sub_newest"));
  });

  it("fails instead of guessing when the row never settles", async () => {
    let n = 0;
    db.row = rowOn("sub_0");
    stripeApi.subscriptions.retrieve.mockImplementation(async (id: string) => {
      n += 1;
      db.row = rowOn(`sub_${n}`);
      return sub(id, "canceled", 50);
    });
    await expect(
      applyRecurringAddonSubscription(sub("sub_x", "active", 100)),
    ).rejects.toThrow(/retry the delivery/);
  });
});

describe("existing behaviour is kept", () => {
  it("the subscription the row holds still switches it off and on", async () => {
    db.row = rowOn("sub_1");
    await applyRecurringAddonSubscription(sub("sub_1", "canceled", 100));
    expect(db.row).toMatchObject({
      active: false,
      stripeSubscriptionId: "sub_1",
    });
    await applyRecurringAddonSubscription(sub("sub_1", "active", 100));
    expect(db.row).toMatchObject({
      active: true,
      stripeSubscriptionId: "sub_1",
    });
  });

  it.each(["active", "canceled"] as const)(
    "a free Founding Trial row is never overwritten by a subscription that reads %s",
    async (status) => {
      const free = rowOn(null, { stripePriceId: COMPLIMENTARY_PRICE_ID });
      db.row = { ...free };
      await applyRecurringAddonSubscription(sub("sub_1", status, 100));
      expect(db.row).toEqual(free);
      expect(db.history).toEqual([]);
      const log = status === "active" ? console.error : console.warn;
      expect(log).toHaveBeenCalledWith(
        expect.stringMatching(
          status === "active" ? /FREE FOUNDING TRIAL/ : /complimentary/,
        ),
        expect.objectContaining({
          subscriptionId: "sub_1",
          customerId: "cus_1",
        }),
      );
    },
  );
});
