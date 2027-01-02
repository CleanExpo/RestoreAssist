/**
 * A cancellation event and a paid fulfilment can run at once. The rule that a
 * dead subscription cannot end a live one therefore has to sit in the write
 * itself: a read before the write passes for both and the last write wins.
 */
import type Stripe from "stripe";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = {
  active: boolean;
  seats: number | null;
  stripeSubscriptionId: string | null;
  stripePriceId: string | null;
};

const db = vi.hoisted(() => ({
  row: null as Row | null,
  revision: 0,
  // A paid fulfilment landing between any read and the write.
  beforeWrite: null as (() => void) | null,
  featureEntitlement: { findUnique: vi.fn(), createMany: vi.fn(), updateMany: vi.fn() },
}));
const stripeApi = vi.hoisted(() => ({ subscriptions: { retrieve: vi.fn(), list: vi.fn() } }));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/stripe", () => ({ stripe: stripeApi }));

import { applyRecurringAddonSubscription } from "../fulfill-recurring-addon";

const paidRow: Row = {
  active: true,
  seats: 2,
  stripeSubscriptionId: "sub_new",
  stripePriceId: "price_seat",
};
const put = (row: Row | null) => {
  db.row = row;
  db.revision += 1;
};

const cancelled = (id: string) =>
  ({
    id,
    status: "canceled",
    metadata: { type: "technician_seats_addon", workspaceId: "ws" },
    items: { data: [{ price: { id: "price_seat" }, quantity: 1 }] },
  }) as unknown as Stripe.Subscription;

describe("a cancellation event for a seat subscription", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    put(null);
    db.beforeWrite = null;
    stripeApi.subscriptions.retrieve.mockImplementation(async (id: string) => cancelled(id));
    stripeApi.subscriptions.list.mockResolvedValue({ data: [] });
    const landing = () => {
      db.beforeWrite?.();
      db.beforeWrite = null;
    };
    db.featureEntitlement.findUnique.mockImplementation(
      async () => db.row && { ...db.row, updatedAt: new Date(db.revision) },
    );
    db.featureEntitlement.updateMany.mockImplementation(
      async ({ where, data }: { where: { updatedAt: Date }; data: Partial<Row> }) => {
        landing();
        if (!db.row || where.updatedAt.getTime() !== db.revision) return { count: 0 };
        put({ ...db.row, ...data });
        return { count: 1 };
      },
    );
    db.featureEntitlement.createMany.mockImplementation(async ({ data }: { data: Row[] }) => {
      landing();
      if (db.row) return { count: 0 };
      put(data[0]);
      return { count: 1 };
    });
  });

  it.each([
    ["there was no row", null],
    ["an older seat was over", { ...paidRow, active: false, stripeSubscriptionId: "sub_old" }],
  ])("cannot end a paid seat that lands between its read and its write: %s", async (_, before) => {
    put(before);
    db.beforeWrite = () => put(paidRow);
    await applyRecurringAddonSubscription(cancelled("sub_old"));
    expect(db.row).toEqual(paidRow);
  });

  it("still records its cancellation when its own subscription's paid row lands first", async () => {
    db.beforeWrite = () => put({ ...paidRow, stripeSubscriptionId: "sub_old" });
    await applyRecurringAddonSubscription(cancelled("sub_old"));
    expect(db.row?.active).toBe(false);
  });

  it("does not touch a seat another subscription pays for", async () => {
    put(paidRow);
    await applyRecurringAddonSubscription(cancelled("sub_old"));
    expect(db.row).toEqual(paidRow);
  });

  it("does not hide a newer subscription that is unpaid but can still charge", async () => {
    const unpaid = { ...paidRow, active: false };
    put(unpaid);
    await applyRecurringAddonSubscription(cancelled("sub_old"));
    expect(db.row).toEqual(unpaid);
  });

  it("still records its own cancellation", async () => {
    put({ ...paidRow, stripeSubscriptionId: "sub_old" });
    await applyRecurringAddonSubscription(cancelled("sub_old"));
    expect(db.row?.active).toBe(false);
  });

  it("creates an inactive row when there is none", async () => {
    await applyRecurringAddonSubscription(cancelled("sub_old"));
    expect(db.row).toMatchObject({ active: false, stripeSubscriptionId: "sub_old" });
  });
});
