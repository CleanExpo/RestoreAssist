/**
 * RA-8707 - a Stripe event about subscription X may only cancel a user who
 * holds X now (or who has no subscription id on file).
 *
 * One rule, three callers: the deleted-subscription handler, the refund
 * handler and the reconcile cron. Each is driven here against an in-memory
 * user table, with no database, so the file runs in a normal unit run.
 *
 * The fake table honours `select`: a caller that forgets to read
 * `subscriptionId` gets `undefined`, exactly as it would from Prisma.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

type Row = {
  id: string;
  email: string;
  stripeCustomerId: string | null;
  subscriptionId: string | null;
  subscriptionStatus: string;
  subscriptionEndsAt: Date | null;
};
type Where = Record<string, unknown>;

const store = vi.hoisted(() => ({
  rows: [] as Row[],
  events: [] as Array<{ userId: string; stripeEventId: string | null }>,
  beforeEventRecorded: null as null | (() => void),
  beforeUserWrite: null as null | (() => void),
  alreadyRecorded: false,
  recordedInTransaction: [] as boolean[],
}));

const fake = vi.hoisted(() => {
  const asRecord = (row: Row) => row as unknown as Record<string, unknown>;
  const matches = (row: Row, where: Where): boolean =>
    Object.entries(where).every(([key, value]) =>
      key === "AND"
        ? (value as Where[]).every((part) => matches(row, part))
        : key === "OR"
          ? (value as Where[]).some((part) => matches(row, part))
          : asRecord(row)[key] === value,
    );
  const pick = (row: Row, select?: Record<string, boolean>) => {
    if (!select) return { ...row };
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(select)) {
      if (select[key]) out[key] = asRecord(row)[key];
    }
    return out;
  };
  const find = async (args: {
    where: Where;
    select?: Record<string, boolean>;
  }) => {
    const hit = store.rows.find((row) => matches(row, args.where));
    return hit ? pick(hit, args.select) : null;
  };
  return { matches, pick, find };
});

vi.mock("@/lib/prisma", () => {
  const client: Record<string, unknown> = {
    user: {
      findFirst: vi.fn(fake.find),
      findUnique: vi.fn(fake.find),
      findMany: vi.fn(async (args: { where: Where }) => {
        // The cron's seat check asks by stripeCustomerId; nothing to report.
        if ("stripeCustomerId" in args.where) return [];
        return store.rows
          .filter(
            (row) =>
              row.subscriptionStatus === "ACTIVE" &&
              row.subscriptionId !== null,
          )
          .map((row) => ({ id: row.id, subscriptionId: row.subscriptionId }));
      }),
      count: vi.fn().mockResolvedValue(0),
      update: vi.fn(async (args: { where: Where; data: Partial<Row> }) => {
        store.beforeUserWrite?.();
        const row = store.rows.find((r) => fake.matches(r, args.where));
        if (!row) {
          // Prisma's "record to update not found".
          throw Object.assign(new Error("No record was found for an update."), {
            code: "P2025",
          });
        }
        Object.assign(row, args.data);
        return { ...row };
      }),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    featureEntitlement: { findMany: vi.fn().mockResolvedValue([]) },
    subscriptionEvent: {
      findUnique: vi.fn(async () => {
        store.beforeEventRecorded?.();
        return store.alreadyRecorded ? { id: "se_0" } : null;
      }),
      findMany: vi.fn(async () => []),
    },
    // RA-8705: the downgrade records the email it owes. What is recorded and
    // sent is tested in subscription-notices.test.ts.
    outboundEmailDelivery: { upsert: vi.fn().mockResolvedValue({ id: "ed_1" }) },
    stripeWebhookEvent: {
      create: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
  };
  // A throw puts the history rows back, as a real transaction would. Work done
  // through any other client than the one handed in is an error here.
  client.$transaction = vi.fn(async (work: (tx: unknown) => Promise<unknown>) => {
    const before = [...store.events];
    try {
      return await work({ ...client, inTransaction: true });
    } catch (err) {
      store.events.splice(0, store.events.length, ...before);
      throw err;
    }
  });
  return { prisma: client };
});

const stripeMock = vi.hoisted(() => ({
  webhooks: { constructEvent: vi.fn() },
  customers: { retrieve: vi.fn() },
  invoices: { retrieve: vi.fn() },
  invoicePayments: { list: vi.fn() },
  subscriptions: { retrieve: vi.fn(), list: vi.fn(), cancel: vi.fn() },
}));
vi.mock("@/lib/stripe", () => ({ stripe: stripeMock }));

vi.mock("@/lib/billing/subscription-event", () => ({
  recordSubscriptionEvent: vi.fn(
    async (
      input: { userId: string; stripeEventId: string | null },
      db?: { inTransaction?: boolean },
    ) => {
      if (store.alreadyRecorded && input.stripeEventId) return { kind: "deduped", existingId: "se_0" };
      store.recordedInTransaction.push(db?.inTransaction === true);
      store.events.push({
        userId: input.userId,
        stripeEventId: input.stripeEventId,
      });
      return { kind: "recorded", id: "se_1" };
    },
  ),
}));
vi.mock("next/headers", () => ({
  headers: vi.fn().mockResolvedValue(new Map([["stripe-signature", "sig"]])),
}));

import {
  downgradeUserToCanceled,
  handleChargeRefunded,
  handleSubscriptionDeleted,
  handleSubscriptionUpdated,
} from "../route";
import { isProvenHolder } from "@/lib/billing/live-base-subscription";
import { reconcileStripe } from "@/lib/cron/reconcile-stripe";
import { prisma } from "@/lib/prisma";
import { PRICING_CONFIG } from "@/lib/pricing";

/** RA-8713: an item on the base plan price, the proof a no-id account needs. */
const BASE_ITEMS = { data: [{ price: { id: PRICING_CONFIG.prices.monthly } }] };

const OWNER_EMAIL = "owner@example.com";

function seedUser(overrides: Partial<Row> = {}): Row {
  const row: Row = {
    id: "user_1",
    email: OWNER_EMAIL,
    stripeCustomerId: "cus_1",
    subscriptionId: "sub_B",
    subscriptionStatus: "ACTIVE",
    subscriptionEndsAt: null,
    ...overrides,
  };
  store.rows = [row];
  return row;
}

const deletedEvent = (subscriptionId: string) =>
  ({
    id: `evt_${subscriptionId}`,
    type: "customer.subscription.deleted",
    data: {
      object: {
        id: subscriptionId,
        customer: "cus_1",
        status: "canceled",
        items: BASE_ITEMS,
      },
    },
  }) as never;

/** A fully refunded charge whose invoice belongs to `subscriptionId`. */
function refundEvent(subscriptionId: string) {
  stripeMock.invoicePayments.list.mockResolvedValue({
    data: [{ invoice: "in_1" }],
  });
  stripeMock.invoices.retrieve.mockResolvedValue({
    id: "in_1",
    parent: { subscription_details: { subscription: subscriptionId } },
  });
  // RA-8709 / RA-8713: the refund reads the subscription and ends it in Stripe.
  stripeMock.subscriptions.retrieve.mockResolvedValue({
    id: subscriptionId,
    status: "active",
    customer: "cus_1",
    items: BASE_ITEMS,
  });
  stripeMock.subscriptions.cancel.mockResolvedValue({ id: subscriptionId });
  return {
    id: `evt_refund_${subscriptionId}`,
    type: "charge.refunded",
    data: {
      object: {
        id: "ch_1",
        refunded: true,
        customer: "cus_1",
        payment_intent: "pi_1",
      },
    },
  } as never;
}

/** Everything written to the console, as one searchable string. */
function logged(...spies: Array<ReturnType<typeof vi.spyOn>>): string {
  return spies
    .flatMap((spy) => spy.mock.calls)
    .map((call) => JSON.stringify(call))
    .join("\n");
}

let warn: ReturnType<typeof vi.spyOn>;
let log: ReturnType<typeof vi.spyOn>;
let error: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  store.rows = [];
  store.events = [];
  store.beforeEventRecorded = null;
  store.beforeUserWrite = null;
  store.alreadyRecorded = false;
  store.recordedInTransaction = [];
  stripeMock.customers.retrieve.mockResolvedValue({
    id: "cus_1",
    deleted: false,
    email: OWNER_EMAIL,
  });
  stripeMock.subscriptions.list.mockResolvedValue({ data: [] });
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  log = vi.spyOn(console, "log").mockImplementation(() => {});
  error = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  warn.mockRestore();
  log.mockRestore();
  error.mockRestore();
});

describe("isProvenHolder (the one rule)", () => {
  const account = (subscriptionId: string | null) => ({
    id: "user_1",
    subscriptionId,
    stripeCustomerId: "cus_1",
  });

  it("an id on file: true only for that subscription", () => {
    expect(isProvenHolder(account("sub_A"), { id: "sub_A" })).toBe(true);
    expect(isProvenHolder(account("sub_B"), { id: "sub_A" })).toBe(false);
  });

  it("no id on file: a base plan that names the account or is its customer's", () => {
    const base = { id: "sub_A", items: BASE_ITEMS };
    expect(isProvenHolder(account(null), { ...base, customer: "cus_1" })).toBe(true);
    expect(
      isProvenHolder(account(null), { ...base, metadata: { userId: "user_1" } }),
    ).toBe(true);
    // Neither named nor the account's customer.
    expect(isProvenHolder(account(null), base)).toBe(false);
    expect(isProvenHolder(account(null), { ...base, customer: "cus_2" })).toBe(false);
  });

  it("RA-8713: no id on file and anything but a proven base plan is false", () => {
    // An add-on (it carries its type marker), one Stripe could not give us,
    // and one on another price.
    const mine = { customer: "cus_1", metadata: { userId: "user_1" } };
    expect(
      isProvenHolder(account(null), {
        id: "sub_A",
        ...mine,
        metadata: { userId: "user_1", type: "technician_seats_addon" },
        items: BASE_ITEMS,
      }),
    ).toBe(false);
    expect(isProvenHolder(account(null), { id: "sub_A", ...mine })).toBe(false);
    expect(
      isProvenHolder(account(null), {
        id: "sub_A",
        ...mine,
        items: { data: [{ price: { id: "price_other" } }] },
      }),
    ).toBe(false);
  });

  it("RA-8708: a subscription Stripe has deleted is held only by the account its record names", () => {
    const gone = { id: "sub_A", metadata: null };
    expect(isProvenHolder(account(null), gone, "user_1")).toBe(true);
    expect(isProvenHolder(account(null), gone, "user_2")).toBe(false);
    expect(isProvenHolder(account(null), gone)).toBe(false);
    // An id on file still decides alone.
    expect(isProvenHolder(account("sub_B"), gone, "user_1")).toBe(false);
  });

  it("a subscription that names another user is never the account's", () => {
    const named = { metadata: { userId: "user_2" } };
    expect(isProvenHolder(account("sub_A"), { id: "sub_A", ...named })).toBe(false);
    expect(
      isProvenHolder(account(null), {
        id: "sub_A",
        ...named,
        customer: "cus_1",
        items: BASE_ITEMS,
      }),
    ).toBe(false);
  });
});

describe("downgradeUserToCanceled", () => {
  it("cancels a user who holds the subscription the event is about", async () => {
    const row = seedUser({ subscriptionId: "sub_A" });
    const outcome = await downgradeUserToCanceled("user_1", { id: "sub_A" });
    expect(outcome).toEqual({ applied: true, from: "ACTIVE" });
    expect(row.subscriptionStatus).toBe("CANCELED");
    expect(row.subscriptionEndsAt).toBeInstanceOf(Date);
  });

  it("refuses a user who holds a different subscription, and logs both ids", async () => {
    const row = seedUser({ subscriptionId: "sub_B" });
    const outcome = await downgradeUserToCanceled("user_1", { id: "sub_A" });
    expect(outcome).toEqual({
      applied: false,
      reason: "holds-another-subscription",
      currentSubscriptionId: "sub_B",
    });
    expect(row.subscriptionStatus).toBe("ACTIVE");
    expect(row.subscriptionEndsAt).toBeNull();
    expect(row.subscriptionId).toBe("sub_B");
    const text = logged(warn);
    expect(text).toContain("sub_A");
    expect(text).toContain("sub_B");
  });

  it("refuses, without throwing, when the user does not exist", async () => {
    const outcome = await downgradeUserToCanceled("user_missing", { id: "sub_A" });
    expect(outcome).toMatchObject({ applied: false, reason: "user-not-found" });
  });

  it("refuses when the user moves to a new subscription between its own read and its write", async () => {
    const row = seedUser({ subscriptionId: "sub_A" });
    store.beforeUserWrite = () => {
      row.subscriptionId = "sub_B";
    };
    const outcome = await downgradeUserToCanceled("user_1", { id: "sub_A" });
    expect(outcome).toEqual({
      applied: false,
      reason: "changed-during-write",
      currentSubscriptionId: "sub_B",
    });
    expect(row.subscriptionStatus).toBe("ACTIVE");
    expect(row.subscriptionEndsAt).toBeNull();
    // A refusal names both ids, whichever way it was refused.
    expect(logged(warn)).toContain("sub_A");
    expect(logged(warn)).toContain("sub_B");
  });

  it("fails, to be decided again, when what the account holds now cannot be read", async () => {
    const row = seedUser({ subscriptionId: "sub_A" });
    store.beforeUserWrite = () => {
      row.subscriptionId = "sub_B";
    };
    vi.mocked(prisma.user.findFirst)
      .mockImplementationOnce(fake.find as never)
      .mockRejectedValueOnce(new Error("down"));
    await expect(downgradeUserToCanceled("user_1", { id: "sub_A" })).rejects.toThrow("changed while Stripe was being read");
    expect(row.subscriptionStatus).toBe("ACTIVE");
  });

  it("a user with no id on file who gains one between the read and the write is left alone", async () => {
    const row = seedUser({ subscriptionId: null });
    store.beforeUserWrite = () => {
      row.subscriptionId = "sub_B";
    };
    const outcome = await downgradeUserToCanceled("user_1", { id: "sub_A" });
    expect(outcome.applied).toBe(false);
    expect(row.subscriptionStatus).toBe("ACTIVE");
  });

  it("does not swallow any other database error", async () => {
    seedUser({ subscriptionId: "sub_A" });
    store.beforeUserWrite = () => {
      throw Object.assign(new Error("connection lost"), { code: "P1001" });
    };
    await expect(downgradeUserToCanceled("user_1", { id: "sub_A" })).rejects.toThrow(
      "connection lost",
    );
  });
});

describe("customer.subscription.deleted", () => {
  it("control: deleting the subscription the user holds cancels them", async () => {
    const row = seedUser({ subscriptionId: "sub_B" });
    await handleSubscriptionDeleted(deletedEvent("sub_B"));
    expect(row.subscriptionStatus).toBe("CANCELED");
    expect(row.subscriptionEndsAt).toBeInstanceOf(Date);
    expect(store.events).toHaveLength(1);
  });

  it("deleting OLD sub_A leaves a user who holds sub_B untouched", async () => {
    const row = seedUser({ subscriptionId: "sub_B" });
    await handleSubscriptionDeleted(deletedEvent("sub_A"));
    expect(row.subscriptionStatus).toBe("ACTIVE");
    expect(row.subscriptionEndsAt).toBeNull();
    expect(row.subscriptionId).toBe("sub_B");
  });

  it("writes no CANCELED history row for the refused event, and logs both ids", async () => {
    seedUser({ subscriptionId: "sub_B" });
    await handleSubscriptionDeleted(deletedEvent("sub_A"));
    expect(store.events).toHaveLength(0);
    const text = logged(warn);
    expect(text).toContain("sub_A");
    expect(text).toContain("sub_B");
    expect(text).toContain("evt_sub_A");
  });

  it("RA-6939 stays covered: a user with no subscription id on file is cancelled through the email fallback", async () => {
    const row = seedUser({ subscriptionId: null });
    await handleSubscriptionDeleted(deletedEvent("sub_A"));
    expect(row.subscriptionStatus).toBe("CANCELED");
    expect(store.events).toHaveLength(1);
  });

  it("control: an old subscription whose customer email matches nobody changes nothing", async () => {
    const row = seedUser({ email: "someone-else@example.com" });
    await handleSubscriptionDeleted(deletedEvent("sub_A"));
    expect(row.subscriptionStatus).toBe("ACTIVE");
    expect(store.events).toHaveLength(0);
  });

  it("does not cancel when the user moves to a new subscription between the lookup and the write", async () => {
    const row = seedUser({ subscriptionId: "sub_A" });
    store.beforeEventRecorded = () => {
      row.subscriptionId = "sub_B";
    };
    await handleSubscriptionDeleted(deletedEvent("sub_A"));
    expect(row.subscriptionStatus).toBe("ACTIVE");
    expect(row.subscriptionEndsAt).toBeNull();
    // The cancellation did not happen, so no history row may say it did.
    expect(store.events).toHaveLength(0);
  });

  it.each([["sub_B"], [null]])(
    "leaves no CANCELED history row when the id becomes %s during the write",
    async (next) => {
      const row = seedUser({ subscriptionId: "sub_A" });
      store.beforeUserWrite = () => {
        row.subscriptionId = next;
      };
      await handleSubscriptionDeleted(deletedEvent("sub_A"));
      expect(row.subscriptionStatus).toBe("ACTIVE");
      expect(store.events).toHaveLength(0);
    },
  );

  it("records the history row inside the same transaction as the change", async () => {
    seedUser({ subscriptionId: "sub_B" });
    await handleSubscriptionDeleted(deletedEvent("sub_B"));
    expect(store.recordedInTransaction).toEqual([true]);
  });

  it("a repeat of a recorded event changes nothing; a reprocess still applies it", async () => {
    const row = seedUser({ subscriptionId: "sub_B" });
    store.alreadyRecorded = true;
    await handleSubscriptionDeleted(deletedEvent("sub_B"));
    expect(row.subscriptionStatus).toBe("ACTIVE");
    await handleSubscriptionDeleted(deletedEvent("sub_B"), true);
    expect(row.subscriptionStatus).toBe("CANCELED");
  });
});

describe("customer.subscription.updated goes through the same conditional write", () => {
  const PERIOD_END = 2_000_000_000;
  // RA-8431: Stripe holds the subscription as the event shows it.
  const updatedEvent = (subscriptionId: string, status: string) => {
    const object = {
      id: subscriptionId,
      status,
      metadata: {},
      items: { data: [{ current_period_end: PERIOD_END, price: { id: "price_plan" } }] },
      ...(["canceled", "incomplete_expired"].includes(status) ? { ended_at: PERIOD_END } : {}),
    };
    stripeMock.subscriptions.retrieve.mockResolvedValue(object);
    return {
      id: `evt_up_${subscriptionId}`,
      type: "customer.subscription.updated",
      data: { object },
    } as never;
  };

  it.each([
    ["canceled", "ACTIVE", "CANCELED"],
    ["past_due", "ACTIVE", "PAST_DUE"],
    ["incomplete_expired", "ACTIVE", "EXPIRED"],
    ["active", "CANCELED", "ACTIVE"],
  ])("control: %s changes the holder from %s to %s", async (status, from, to) => {
    const row = seedUser({ subscriptionId: "sub_B", subscriptionStatus: from });
    await handleSubscriptionUpdated(updatedEvent("sub_B", status));
    expect(row.subscriptionStatus).toBe(to);
    expect(row.subscriptionEndsAt).toEqual(new Date(PERIOD_END * 1000));
    expect(store.events).toHaveLength(1);
    expect(store.recordedInTransaction).toEqual([true]);
  });

  for (const when of ["beforeEventRecorded", "beforeUserWrite"] as const) {
    it.each([
      ["canceled", "ACTIVE", "sub_B"],
      ["past_due", "ACTIVE", "sub_B"],
      ["incomplete_expired", "ACTIVE", "sub_B"],
      ["active", "CANCELED", "sub_B"],
      ["canceled", "ACTIVE", null],
    ])(
      `%s for a user %s who moves to %s (${when}) changes nothing and records nothing`,
      async (status, from, next) => {
        const row = seedUser({ subscriptionId: "sub_A", subscriptionStatus: from });
        store[when] = () => {
          row.subscriptionId = next;
        };
        await handleSubscriptionUpdated(updatedEvent("sub_A", status));
        expect(row.subscriptionStatus).toBe(from);
        expect(row.subscriptionEndsAt).toBeNull();
        expect(store.events).toHaveLength(0);
        expect(logged(warn)).toContain("sub_A");
        if (next) expect(logged(warn)).toContain(next);
      },
    );
  }

  it("control: an unchanged status refreshes the holder's period end", async () => {
    const row = seedUser({ subscriptionId: "sub_B" });
    await handleSubscriptionUpdated(updatedEvent("sub_B", "active"));
    expect(row.subscriptionEndsAt).toEqual(new Date(PERIOD_END * 1000));
  });

  it("does not put an old plan's period end on a new plan", async () => {
    const row = seedUser({ subscriptionId: "sub_A" });
    store.beforeUserWrite = () => {
      row.subscriptionId = "sub_B";
    };
    await handleSubscriptionUpdated(updatedEvent("sub_A", "active"));
    expect(row.subscriptionEndsAt).toBeNull();
    expect(logged(warn)).toContain("sub_A");
    expect(logged(warn)).toContain("sub_B");
  });

  it("does not swallow any other database error", async () => {
    seedUser({ subscriptionId: "sub_B" });
    store.beforeUserWrite = () => {
      throw new Error("connection lost");
    };
    await expect(
      handleSubscriptionUpdated(updatedEvent("sub_B", "canceled")),
    ).rejects.toThrow("connection lost");
    expect(store.events).toHaveLength(0);
  });

  it("a repeat of a recorded event changes nothing; a reprocess still applies it", async () => {
    const row = seedUser({ subscriptionId: "sub_B" });
    store.alreadyRecorded = true;
    await handleSubscriptionUpdated(updatedEvent("sub_B", "canceled"));
    expect(row.subscriptionStatus).toBe("ACTIVE");
    await handleSubscriptionUpdated(updatedEvent("sub_B", "canceled"), true);
    expect(row.subscriptionStatus).toBe("CANCELED");
  });
});

describe("charge.refunded goes through the same rule", () => {
  it("a refund on a replaced subscription leaves the current one alone", async () => {
    const row = seedUser({ subscriptionId: "sub_B" });
    await handleChargeRefunded(refundEvent("sub_A"));
    expect(row.subscriptionStatus).toBe("ACTIVE");
    expect(row.subscriptionEndsAt).toBeNull();
    const text = logged(warn, log);
    expect(text).toContain("sub_A");
    expect(text).toContain("sub_B");
  });

  it("control: a refund on the subscription the user holds cancels them", async () => {
    const row = seedUser({ subscriptionId: "sub_B" });
    await handleChargeRefunded(refundEvent("sub_B"));
    expect(row.subscriptionStatus).toBe("CANCELED");
  });

  it("control: a refund for a user with no subscription id on file cancels them", async () => {
    const row = seedUser({ subscriptionId: null });
    await handleChargeRefunded(refundEvent("sub_A"));
    expect(row.subscriptionStatus).toBe("CANCELED");
  });
});

describe("reconcile cron goes through the same rule", () => {
  it("control: a subscription Stripe reports canceled downgrades its holder", async () => {
    const row = seedUser({ subscriptionId: "sub_A" });
    stripeMock.subscriptions.retrieve.mockResolvedValue({
      id: "sub_A",
      status: "canceled",
    });
    const result = await reconcileStripe();
    expect(row.subscriptionStatus).toBe("CANCELED");
    expect(result.itemsProcessed).toBe(1);
  });

  it("does not downgrade a user who moved to a new subscription while Stripe was being asked", async () => {
    const row = seedUser({ subscriptionId: "sub_A" });
    stripeMock.subscriptions.retrieve.mockImplementation(async () => {
      row.subscriptionId = "sub_B";
      return { id: "sub_A", status: "canceled" };
    });
    const result = await reconcileStripe();
    expect(row.subscriptionStatus).toBe("ACTIVE");
    expect(row.subscriptionEndsAt).toBeNull();
    expect(result.itemsProcessed).toBe(0);
  });

  it("applies the same rule when Stripe no longer knows the subscription", async () => {
    const row = seedUser({ subscriptionId: "sub_A" });
    stripeMock.subscriptions.retrieve.mockImplementation(async () => {
      row.subscriptionId = "sub_B";
      throw Object.assign(new Error("No such subscription"), {
        code: "resource_missing",
      });
    });
    const result = await reconcileStripe();
    expect(row.subscriptionStatus).toBe("ACTIVE");
    expect(result.itemsProcessed).toBe(0);
  });

  it("control: a subscription Stripe no longer knows downgrades its holder", async () => {
    const row = seedUser({ subscriptionId: "sub_A" });
    stripeMock.subscriptions.retrieve.mockRejectedValue(
      Object.assign(new Error("No such subscription"), {
        code: "resource_missing",
      }),
    );
    const result = await reconcileStripe();
    expect(row.subscriptionStatus).toBe("CANCELED");
    expect(result.itemsProcessed).toBe(1);
  });
});
