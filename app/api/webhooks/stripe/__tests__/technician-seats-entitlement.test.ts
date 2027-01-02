/**
 * RA-6920 B6 — proves the Stripe webhook persists the purchased seat count on
 * the FeatureEntitlement for the quantity-based TECHNICIAN_SEATS add-on, and
 * leaves `seats` untouched for a flat add-on.
 *
 * Uses the REAL add-on registry so it exercises the actual TECHNICIAN_SEATS
 * descriptor (`perSeat: true`, subscriptionType `technician_seats_addon`).
 * Only Stripe + Prisma are mocked.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type Stripe from "stripe";

// Stripe still says what the event said.
const retrieve = vi.hoisted(() => vi.fn());
vi.mock("@/lib/stripe", () => ({ stripe: { subscriptions: { retrieve } } }));
vi.mock("@/lib/prisma", () => ({
  // No row yet: a first purchase.
  prisma: { featureEntitlement: { upsert: vi.fn(), createMany: vi.fn(async () => ({ count: 1 })), findUnique: async () => null } },
}));

import { prisma } from "@/lib/prisma";
import { handleRecurringAddonSubscription } from "../route";

const mockUpsert = (
  prisma as unknown as {
    featureEntitlement: { upsert: ReturnType<typeof vi.fn> };
  }
).featureEntitlement.upsert;

const mockCreateMany = (
  prisma as unknown as { featureEntitlement: { createMany: ReturnType<typeof vi.fn> } }
).featureEntitlement.createMany;

function makeSubscription(
  subscriptionType: string,
  quantity: number | undefined,
  status: Stripe.Subscription.Status = "active",
): Stripe.Subscription {
  return {
    id: "sub_seats_1",
    status,
    metadata: {
      type: subscriptionType,
      sku: "IGNORED_BY_HANDLER",
      workspaceId: "ws_9",
      userId: "u_9",
    },
    items: {
      data: [{ price: { id: "price_seats_1" }, quantity }],
    },
  } as unknown as Stripe.Subscription;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("handleRecurringAddonSubscription — TECHNICIAN_SEATS seat count (RA-6920 B6)", () => {
  it("persists the purchased seat count on the entitlement", async () => {
    const event = makeSubscription("technician_seats_addon", 5);
    retrieve.mockResolvedValue(event);
    expect(await handleRecurringAddonSubscription(event)).toBe(true);
    expect(mockCreateMany.mock.calls[0][0].data).toEqual([
      expect.objectContaining({ workspaceId: "ws_9", sku: "TECHNICIAN_SEATS", seats: 5, active: true }),
    ]);
  });

  it("defaults seats to 1 when the subscription item omits a quantity", async () => {
    const event = makeSubscription("technician_seats_addon", undefined);
    retrieve.mockResolvedValue(event);
    await handleRecurringAddonSubscription(event);
    expect(mockCreateMany.mock.calls[0][0].data[0].seats).toBe(1);
  });

  it("leaves seats undefined for a flat add-on (FLOORPLAN_UNDERLAY)", async () => {
    await handleRecurringAddonSubscription(
      makeSubscription("floorplan_underlay_addon", 5),
    );
    const arg = mockUpsert.mock.calls[0][0];
    // A flat add-on never writes a seat count even if Stripe reports a quantity.
    expect(arg.create.seats).toBeUndefined();
    expect(arg.update.seats).toBeUndefined();
  });
});
