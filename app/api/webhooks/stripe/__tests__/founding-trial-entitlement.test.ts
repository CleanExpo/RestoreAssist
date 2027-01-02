/**
 * RA-7721 — a Founding Trial grant is free and stays free. A Stripe
 * subscription event (a checkout opened before the grant, a quantity change,
 * a cancellation) must never overwrite or deactivate a complimentary
 * entitlement, while two events racing on a PAID row must still be applied.
 *
 * Uses the REAL registry and a small store that behaves like Prisma's upsert
 * with a non-unique filter: an existing row the filter rejects falls through
 * to create and fails on the unique key (P2002).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type Stripe from "stripe";
import { Prisma } from "@prisma/client";

type Row = Record<string, unknown> & { stripePriceId: string | null };
const store = vi.hoisted(() => ({
  rows: new Map<string, Record<string, unknown>>(),
  loseNextWrite: false,
}));

// What Stripe holds now: a changed seat count is asked of it again.
const retrieve = vi.hoisted(() => vi.fn());
vi.mock("@/lib/stripe", () => ({ stripe: { subscriptions: { retrieve } } }));
vi.mock("@/lib/prisma", () => {
  const key = (w: { workspaceId: string; sku: string }) => `${w.workspaceId}:${w.sku}`;
  const conflict = () =>
    new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
      code: "P2002",
      clientVersion: "test",
    });
  return {
    prisma: {
      featureEntitlement: {
        upsert: vi.fn(async ({ where, create, update }) => {
          const k = key(where.workspaceId_sku);
          const row = store.rows.get(k) as Row | undefined;
          // Evaluate the filter the code actually sent, with SQL null rules:
          // NOT (col = x) is not true when col is null.
          type Cond = { stripePriceId?: string | null; NOT?: { stripePriceId: string } };
          const holds = (c: Cond, r: Row) =>
            c.NOT
              ? r.stripePriceId !== null && r.stripePriceId !== c.NOT.stripePriceId
              : r.stripePriceId === c.stripePriceId;
          const matches =
            row && (!where.OR || (where.OR as Cond[]).some((c) => holds(c, row)));
          if (row && matches && !store.loseNextWrite) {
            Object.assign(row, update);
            return row;
          }
          if (row || store.loseNextWrite) {
            store.loseNextWrite = false;
            throw conflict();
          }
          store.rows.set(k, { ...create });
          return create;
        }),
        updateMany: vi.fn(async ({ where, data }) => {
          // Evaluate the conditions the code actually sent, including SQL null rules.
          const holdsAll = (
            r: Record<string, unknown>,
            and: { OR: Record<string, unknown>[] }[] = [],
          ) =>
            and.every(({ OR }) =>
              OR.some((c) =>
                Object.entries(c).every(([col, want]) =>
                  want && typeof want === "object" && "notIn" in want
                    ? r[col] != null &&
                      !(want.notIn as unknown[]).includes(r[col])
                    : r[col] === want,
                ),
              ),
            );
          const row = store.rows.get(key(where));
          if (store.loseNextWrite) {
            store.loseNextWrite = false;
            return { count: 0 };
          }
          if (!row || !holdsAll(row, where.AND)) return { count: 0 };
          Object.assign(row, data);
          return { count: 1 };
        }),
        create: vi.fn(async ({ data }) => {
          const k = key(data);
          if (store.rows.has(k)) throw conflict();
          store.rows.set(k, { ...data });
          return data;
        }),
        findUnique: vi.fn(async ({ where }) => {
          return store.rows.get(key(where.workspaceId_sku)) ?? null;
        }),
      },
    },
  };
});

import { handleRecurringAddonSubscription as handle } from "../route";

/** The event, while Stripe still says the same. */
const handleRecurringAddonSubscription = (event: Stripe.Subscription) => {
  retrieve.mockResolvedValue(event);
  return handle(event);
};

function seatSubscription(
  status: Stripe.Subscription.Status,
  quantity = 1,
): Stripe.Subscription {
  return {
    id: "sub_new",
    status,
    metadata: { type: "technician_seats_addon", workspaceId: "ws_9", userId: "u_9" },
    items: { data: [{ price: { id: "price_seats_1" }, quantity }] },
  } as unknown as Stripe.Subscription;
}

const GRANT = {
  workspaceId: "ws_9",
  sku: "TECHNICIAN_SEATS",
  active: true,
  seats: 999,
  stripeSubscriptionId: null,
  stripePriceId: "complimentary:founding-trial",
};

beforeEach(() => {
  store.rows.clear();
  store.loseNextWrite = false;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("Stripe events never replace a Founding Trial grant (RA-7721)", () => {
  it.each([
    ["a checkout opened before the grant completes", "active" as const],
    ["the subscription is cancelled", "canceled" as const],
    ["payment fails", "past_due" as const],
  ])("keeps 999 free seats when %s", async (_label, status) => {
    store.rows.set("ws_9:TECHNICIAN_SEATS", { ...GRANT });
    const handled = await handleRecurringAddonSubscription(
      seatSubscription(status, 1),
    );
    expect(handled).toBe(true);
    expect(store.rows.get("ws_9:TECHNICIAN_SEATS")).toEqual(GRANT);
  });

  it("flags an ACTIVE paid subscription on a free add-on loudly, with its ids, for the owner", async () => {
    store.rows.set("ws_9:TECHNICIAN_SEATS", { ...GRANT });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await handleRecurringAddonSubscription({
      ...seatSubscription("active", 1),
      customer: "cus_9",
    } as Stripe.Subscription);
    expect(store.rows.get("ws_9:TECHNICIAN_SEATS")).toEqual(GRANT);
    expect(err).toHaveBeenCalledWith(
      expect.stringContaining("needs owner review"),
      expect.objectContaining({ subscriptionId: "sub_new", customerId: "cus_9", status: "active" }),
    );
  });

  it("still applies an event to a paid row", async () => {
    store.rows.set("ws_9:TECHNICIAN_SEATS", {
      ...GRANT,
      seats: 2,
      stripeSubscriptionId: "sub_new",
      stripePriceId: "price_seats_1",
    });
    await handleRecurringAddonSubscription(seatSubscription("active", 5));
    expect(store.rows.get("ws_9:TECHNICIAN_SEATS")).toMatchObject({
      seats: 5,
      stripeSubscriptionId: "sub_new",
    });
  });

  it("retries, rather than drops, an event that races another on a paid row", async () => {
    store.rows.set("ws_9:TECHNICIAN_SEATS", {
      ...GRANT,
      active: false,
      seats: 3,
      stripeSubscriptionId: "sub_new",
      stripePriceId: "price_seats_1",
    });
    store.loseNextWrite = true; // the first write loses a race
    await handleRecurringAddonSubscription(seatSubscription("active", 3));
    expect(store.rows.get("ws_9:TECHNICIAN_SEATS")).toMatchObject({
      active: true,
      seats: 3,
    });
  });
});
