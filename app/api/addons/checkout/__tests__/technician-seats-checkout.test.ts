/**
 * RA-6920 B6 — proves the checkout route bills the quantity-based
 * TECHNICIAN_SEATS add-on per seat while leaving every flat add-on at
 * quantity 1.
 *
 * Unlike the sibling `registry-recurring-addon.test.ts` (which mocks the
 * registry with a fixture to prove genericity), this test uses the REAL
 * registry so it exercises the actual TECHNICIAN_SEATS descriptor
 * (`perSeat: true`) end to end. Stripe, next-auth, rate-limiter, idempotency,
 * Prisma and the workspace provider are mocked exactly as in the sibling tests.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// RA-8845: checkout now refuses a pack whose feature cannot work. This suite
// tests the sale mechanics of Floor Plan Underlay for the day a fetched
// listing plan can be saved, so both flag exports are set to that state
// together (never one without the other), the gate still reads the legal env
// switch, and the switch is set on for every test in this file.
vi.mock("@/lib/sketch/underlay-import-flag", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/lib/sketch/underlay-import-flag")>();
  return {
    ...real,
    UNDERLAY_URL_SAVE_BUILT: true,
    isUnderlayUrlImportEnabled: () =>
      real.parseUnderlayUrlImportEnv(
        process.env.NEXT_PUBLIC_UNDERLAY_URL_IMPORT,
      ),
  };
});
beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_UNDERLAY_URL_IMPORT", "1");
});
afterEach(() => {
  vi.unstubAllEnvs();
});
import { createHash } from "node:crypto";
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: vi.fn(async () => null),
}));
vi.mock("@/lib/idempotency", () => ({
  getIdempotencyKey: vi.fn(() => ({ ok: true, key: "click-key-1" })),
  withIdempotency: vi.fn(
    async (
      req: NextRequest,
      _scope: string,
      handler: (raw: string) => Promise<Response>,
    ) => handler(await req.text()),
  ),
}));

const stripeMock = vi.hoisted(() => ({
  customers: { create: vi.fn() },
  prices: { create: vi.fn() },
  checkout: {
    sessions: { create: vi.fn(), list: vi.fn(), expire: vi.fn() },
  },
  subscriptions: { retrieve: vi.fn(), update: vi.fn() },
}));
vi.mock("@/lib/stripe", () => ({ stripe: stripeMock }));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: vi.fn(), updateMany: vi.fn(async () => ({ count: 1 })) },
    workspace: { findMany: vi.fn(async () => [{ id: "ws_9" }]), findFirst: vi.fn() },
    featureEntitlement: { findUnique: vi.fn(), updateMany: vi.fn() },
    // No Founding Trial grant is being checked for this workspace, and no other
    // seat order is going through.
    idempotencyRecord: {
      findFirst: vi.fn(async () => null),
      findUnique: async () => null,
      createMany: vi.fn(async () => ({ count: 1 })),
      updateMany: vi.fn(async () => ({ count: 1 })),
      deleteMany: vi.fn(async () => ({ count: 1 })),
    },
  },
}));

vi.mock("@/lib/workspace/provider-connections", () => ({
  getWorkspaceForUser: vi.fn(),
}));
vi.mock("@/lib/workspace/provision", () => ({
  ensureWorkspaceForUser: vi.fn(async () => ({
    workspaceId: "ws_9",
    workspaceName: "Fixture Restoration",
    alreadyExisted: true,
  })),
}));
vi.mock("@/lib/billing/fulfill-recurring-addon", () => ({
  syncRecurringAddonsFromStripe: vi.fn(async () => ({
    examined: 0,
    granted: 0,
  })),
  openSeatSubscription: vi.fn(async () => null),
  applyRecurringAddonSubscription: vi.fn(async () => true),
}));
vi.mock("@/lib/billing/require-billing-owner", () => ({
  refuseNonOwner: vi.fn(async () => null),
}));
vi.mock("@/lib/analytics/track", () => ({ track: vi.fn(async () => {}) }));
vi.mock("@/lib/billing/technician-seats", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/billing/technician-seats")>()),
  technicianSeatUsage: vi.fn(),
}));
vi.mock("@/lib/observability", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/observability")>()),
  reportError: vi.fn(),
}));

import { POST } from "../route";
import { getServerSession } from "next-auth";
import { prisma } from "@/lib/prisma";
import { getWorkspaceForUser } from "@/lib/workspace/provider-connections";
import { ensureWorkspaceForUser } from "@/lib/workspace/provision";
import {
  applyRecurringAddonSubscription,
  openSeatSubscription,
  syncRecurringAddonsFromStripe,
} from "@/lib/billing/fulfill-recurring-addon";
import {
  technicianSeatUsage,
} from "@/lib/billing/technician-seats";
import { track } from "@/lib/analytics/track";

function makeRequest(body: unknown) {
  return new NextRequest("http://localhost/api/addons/checkout", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
}

const ORDER_NAME = createHash("sha256").update("click-key-1").digest("hex");

/** An order for one seat on top of `held`, as a page drawn from that count sends it. */
const seatOrder = (held = 0, extra: object = {}) => {
  vi.mocked(technicianSeatUsage).mockResolvedValue({ purchased: held, used: held, buy: 1, buyForInvite: 1 } as never);
  return makeRequest({ addonKey: "TECHNICIAN_SEATS", expectedSeats: held, seatTotal: held + 1, ...extra });
};

describe("POST /api/addons/checkout — TECHNICIAN_SEATS per-seat quantity (RA-6920 B6)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getServerSession).mockResolvedValue({
      user: { id: "u1", email: "owner@example.com", name: "Owner" },
    } as never);
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      role: "ADMIN",
      subscriptionStatus: "ACTIVE",
      stripeCustomerId: "cus_1",
      subscriptionId: "sub_base_1",
      organizationId: "org_1",
    } as never);
    vi.mocked(prisma.workspace.findFirst).mockResolvedValue({
      id: "ws_9",
    } as never);
    stripeMock.checkout.sessions.list.mockResolvedValue({ data: [] });
    stripeMock.checkout.sessions.expire.mockResolvedValue({});
    vi.mocked(getWorkspaceForUser).mockResolvedValue({
      id: "ws_9",
      name: "Fixture Restoration",
    });
    stripeMock.checkout.sessions.create.mockResolvedValue({
      id: "cs_seats_1",
      url: "https://checkout.stripe.com/seats",
    });
    // No seat pack yet: the first purchase goes through Checkout.
    vi.mocked(prisma.featureEntitlement.findUnique).mockResolvedValue(null);
  });

  it("bills the number of seats the button named as the line-item quantity", async () => {
    vi.mocked(technicianSeatUsage).mockResolvedValue({ purchased: 0, used: 5, buy: 5, buyForInvite: 6 } as never);
    const res = await POST(makeRequest({ addonKey: "TECHNICIAN_SEATS", expectedSeats: 0, seatTotal: 5 }));
    expect(res.status).toBe(200);

    const arg = stripeMock.checkout.sessions.create.mock.calls[0][0];
    expect(arg.mode).toBe("subscription");
    const lineItem = arg.line_items[0];
    expect(lineItem.quantity).toBe(5);
    // Per-seat price is unchanged — Stripe multiplies by quantity.
    expect(lineItem.price_data.unit_amount).toBe(1100); // $11.00/seat
    expect(lineItem.price_data.product_data.metadata.sku).toBe(
      "TECHNICIAN_SEATS",
    );
    expect(arg.subscription_data.metadata).toMatchObject({
      type: "technician_seats_addon",
      sku: "TECHNICIAN_SEATS",
      workspaceId: "ws_9",
    });
  });

  // A Team tab left open over the release: with a seat spare, its one-seat order
  // would be a charge nobody needs.
  it.each([{}, { quantity: 1, addingTechnician: true }, { quantity: 1, expectedSeats: 2 }])(
    "sells nothing to a page that names no total (%j)",
    async (old) => {
      const res = await POST(makeRequest({ addonKey: "TECHNICIAN_SEATS", ...old }));
      expect(res.status).toBe(409);
      expect((await res.json()).error.message).toMatch(/Nothing was charged. Refresh the page/);
      expect(stripeMock.customers.create).not.toHaveBeenCalled();
      expect(stripeMock.subscriptions.retrieve).not.toHaveBeenCalled();
      expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
    },
  );

  it.each([0, -3, 2.5, 101])(
    "rejects an out-of-range seat quantity (%s) with 400 and no Stripe call",
    async (bad) => {
      const res = await POST(
        makeRequest({ addonKey: "TECHNICIAN_SEATS", quantity: bad }),
      );
      expect(res.status).toBe(400);
      expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
    },
  );

  it("ignores quantity for a flat add-on — FLOORPLAN_UNDERLAY stays at 1", async () => {
    await POST(
      makeRequest({ addonKey: "FLOORPLAN_UNDERLAY", quantity: 5 }),
    );
    const arg = stripeMock.checkout.sessions.create.mock.calls[0][0];
    expect(arg.line_items[0].quantity).toBe(1);
    expect(arg.line_items[0].price_data.product_data.metadata.sku).toBe(
      "FLOORPLAN_UNDERLAY",
    );
  });

  it("J-09: with seats already active, adds to the existing subscription instead of a second checkout", async () => {
    vi.mocked(prisma.featureEntitlement.findUnique).mockResolvedValue({
      active: true,
      stripeSubscriptionId: "sub_seats_1",
    } as never);
    stripeMock.subscriptions.retrieve.mockResolvedValue({
      id: "sub_seats_1",
      status: "active",
      items: { data: [{ id: "si_1", quantity: 2 }] },
    });
    stripeMock.subscriptions.update.mockResolvedValue({ id: "sub_seats_1" });

    const res = await POST(seatOrder(2));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ updated: true, seats: 3 });
    expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
    expect(stripeMock.subscriptions.update).toHaveBeenCalledWith(
      "sub_seats_1",
      {
        items: [{ id: "si_1", quantity: 3 }],
        proration_behavior: "create_prorations",
        metadata: { lastSeatOrder: ORDER_NAME },
      },
      { idempotencyKey: "addon-seats:u1:click-key-1", timeout: 20_000, maxNetworkRetries: 1 },
    );
    // RA-8029: the shared writer saves the count, so a newer one keeps its place.
    expect(applyRecurringAddonSubscription).toHaveBeenCalledWith(expect.objectContaining({ id: "sub_seats_1" }));
  });

  // RA-8271: the buyer's page sends the seat count it last saw. A press whose
  // reply was lost and is repeated with a new Idempotency-Key must not buy a
  // second seat: Stripe already holds the raised count, so it no longer
  // matches and nothing is charged.
  describe("expectedSeats: a seat is added only to the count the buyer saw", () => {
    beforeEach(() => {
      vi.mocked(prisma.featureEntitlement.findUnique).mockResolvedValue({
        active: true,
        stripeSubscriptionId: "sub_seats_1",
      } as never);
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: "sub_seats_1",
        status: "active",
        items: { data: [{ id: "si_1", quantity: 2 }] },
      });
      stripeMock.subscriptions.update.mockResolvedValue({ id: "sub_seats_1" });
    });

    it("adds the seat when Stripe still holds the count the buyer saw", async () => {
      const res = await POST(seatOrder(2));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ updated: true, seats: 3 });
      expect(stripeMock.subscriptions.update).toHaveBeenCalledTimes(1);
    });

    it("charges nothing and says so when the count already moved (a repeated press)", async () => {
      const res = await POST(seatOrder(1));
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.error.code).toBe("CONFLICT");
      expect(body.error.message).toMatch(/already has 2 field technician seats/);
      // An earlier press may have been charged, so it never says nothing was.
      expect(body.error.message).toMatch(/this press added none. An earlier press may already be in that number/);
      expect(body.error.message).not.toMatch(/Nothing was charged/);
      expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
      expect(applyRecurringAddonSubscription).not.toHaveBeenCalled();
    });

    it.each([[-1], [1.5], ["2"], [null]])("rejects expectedSeats %j before touching Stripe", async (bad) => {
      const res = await POST(makeRequest({ addonKey: "TECHNICIAN_SEATS", expectedSeats: bad }));
      expect(res.status).toBe(400);
      expect(stripeMock.subscriptions.retrieve).not.toHaveBeenCalled();
      expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
    });
  });

  describe("seatTotal: only the number on the button is ever bought", () => {
    const needs = (purchased: number, buy: number, buyForInvite = buy + 1) =>
      vi.mocked(technicianSeatUsage).mockResolvedValue({ purchased, buy, buyForInvite } as never);
    const order = (expectedSeats: number, seatTotal: number, addingTechnician = false, expectedUsed?: number) =>
      POST(makeRequest({ addonKey: "TECHNICIAN_SEATS", expectedSeats, seatTotal, addingTechnician, expectedUsed }));
    const paying = (quantity: number) => {
      vi.mocked(prisma.featureEntitlement.findUnique).mockResolvedValue({
        active: true,
        stripeSubscriptionId: "sub_seats_1",
      } as never);
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: "sub_seats_1",
        status: "active",
        items: { data: [{ id: "si_1", quantity }] },
      });
      stripeMock.subscriptions.update.mockResolvedValue({ id: "sub_seats_1" });
    };
    const hold = vi.mocked(prisma.idempotencyRecord) as unknown as Record<"createMany" | "updateMany" | "deleteMany", ReturnType<typeof vi.fn>>;
    const charged = () => stripeMock.subscriptions.update.mock.calls.map((c) => c[1].items[0].quantity);

    beforeEach(() => {
      vi.mocked(openSeatSubscription).mockReset().mockResolvedValue(null);
      vi.mocked(prisma.user.findUnique).mockResolvedValue({
        role: "ADMIN",
        subscriptionStatus: "ACTIVE",
        stripeCustomerId: "cus_1",
        subscriptionId: "sub_base_1",
        organizationId: "org_1",
      } as never);
    });

    it("tops a short team up to the total shown, past 100 too", async () => {
      paying(1);
      needs(1, 2);
      expect((await order(1, 3)).status).toBe(200);
      needs(1, 101);
      expect((await order(1, 102)).status).toBe(200);
      expect(charged()).toEqual([3, 102]);
    });

    it.each([
      ["another tab already bought them", 3, 1, 1, 3],
      ["a technician became a manager", 1, 1, 1, 3],
      ["someone else joined", 1, 3, 1, 3],
      ["the row and Stripe disagree", 2, 2, 1, 3],
    ])("charges nothing when %s", async (_why, held, buy, expected, total) => {
      paying(held === 2 ? 1 : held);
      needs(held, buy);
      const res = await order(expected, total);
      expect(res.status).toBe(409);
      expect((await res.json()).error.message).toMatch(/Nothing was charged|this press added none/);
      expect(charged()).toEqual([]);
      expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
    });

    it("charges nothing for a shortage that has gone, though the number would be the same", async () => {
      paying(1);
      vi.mocked(technicianSeatUsage).mockResolvedValue({ purchased: 1, used: 1, buy: 1, buyForInvite: 1 } as never);
      expect((await order(1, 2, false, 2)).status).toBe(409);
      expect(charged()).toEqual([]);
      expect((await order(1, 2, false, 1)).status).toBe(200);
      expect(charged()).toEqual([2]);
    });

    it("sells nothing for an invite that already fits", async () => {
      paying(2);
      needs(2, 1, 0);
      expect((await order(2, 2, true)).status).toBe(409);
      expect(charged()).toEqual([]);
    });

    it("makes no second order while one is going through, and doesn't save that answer", async () => {
      paying(1);
      needs(1, 2);
      hold.createMany.mockResolvedValueOnce({ count: 0 });
      const res = await order(1, 3);
      expect(res.status).toBe(409);
      expect((await res.json()).error.message).toMatch(/still going through/);
      // The same key may be the order going through, so a retry must ask again.
      expect(res.headers.get("X-RestoreAssist-Idempotency-No-Cache")).toBe("true");
      expect(syncRecurringAddonsFromStripe).not.toHaveBeenCalled();
      expect(stripeMock.subscriptions.retrieve).not.toHaveBeenCalled();
      expect(charged()).toEqual([]);
    });

    it("holds a first purchase too, before a Stripe customer is made", async () => {
      vi.mocked(prisma.user.findUnique).mockResolvedValue({
        role: "ADMIN", subscriptionStatus: "ACTIVE", stripeCustomerId: null, organizationId: "org_1",
      } as never);
      needs(0, 3);
      hold.createMany.mockResolvedValueOnce({ count: 0 });
      expect((await order(0, 3)).status).toBe(409);
      expect(stripeMock.customers.create).not.toHaveBeenCalled();
      expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
    });

    it("uses the Stripe customer another order made meanwhile", async () => {
      const buyer = { role: "ADMIN", subscriptionStatus: "ACTIVE", stripeCustomerId: null, organizationId: "org_1" };
      vi.mocked(prisma.user.findUnique)
        .mockResolvedValueOnce(buyer as never)
        .mockResolvedValue({ ...buyer, stripeCustomerId: "cus_other_tab" } as never);
      needs(0, 3);
      expect((await order(0, 3)).status).toBe(200);
      expect(stripeMock.customers.create).not.toHaveBeenCalled();
      expect(stripeMock.checkout.sessions.create.mock.calls[0][0].customer).toBe("cus_other_tab");
    });

    it("opens no second checkout when the first was paid while this one was being made", async () => {
      needs(0, 3);
      vi.mocked(syncRecurringAddonsFromStripe)
        .mockResolvedValueOnce({ examined: 0, granted: 0 })
        .mockImplementationOnce(async () => {
          // The paid session is in neither open list; its subscription is found here.
          needs(3, 1);
          return { examined: 1, granted: 1 };
        });
      // As Stripe answers once it is paid: that is not an unpaid invoice.
      vi.mocked(openSeatSubscription).mockResolvedValue("paid");
      expect((await order(0, 3)).status).toBe(409);
      expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
    });

    it("opens no second checkout while a subscription that can still charge is unpaid", async () => {
      needs(0, 3);
      vi.mocked(openSeatSubscription).mockResolvedValueOnce("unpaid");
      expect((await order(0, 3)).status).toBe(402);
      expect(openSeatSubscription).toHaveBeenCalledWith("cus_1", "ws_9");
      expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
    });

    it("opens no checkout when the team grew while the old links were being closed", async () => {
      needs(0, 3);
      vi.mocked(syncRecurringAddonsFromStripe)
        .mockResolvedValueOnce({ examined: 0, granted: 0 })
        .mockImplementationOnce(async () => {
          needs(0, 4);
          return { examined: 0, granted: 0 };
        });
      expect((await order(0, 3)).status).toBe(409);
      expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
    });

    it("never calls a paid subscription the count has missed a debt, and sells nothing beside it", async () => {
      needs(0, 3);
      vi.mocked(openSeatSubscription).mockResolvedValueOnce("paid");
      expect((await order(0, 3)).status).toBe(409);
      expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
    });

    it("sells seats again when Stripe no longer has the old subscription", async () => {
      paying(1);
      needs(0, 3);
      stripeMock.subscriptions.retrieve.mockRejectedValueOnce(Object.assign(new Error("gone"), { code: "resource_missing" }));
      expect((await order(0, 3)).status).toBe(200);
      stripeMock.checkout.sessions.create.mockClear();
      stripeMock.subscriptions.retrieve.mockRejectedValueOnce(new Error("Stripe is down"));
      expect((await order(0, 3)).status).toBeGreaterThanOrEqual(500);
      expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
    });

    // Only a true `true` is an order for an invite: 4 seats here, against 3 without one.
    it.each([[true, 4], [undefined, 3], [false, 3], ["yes", 3], ["true", 3], [1, 3]])(
      "addingTechnician %j orders %i seats",
      async (flag, seats) => {
        const press = (seatTotal: number) =>
          POST(makeRequest({ addonKey: "TECHNICIAN_SEATS", expectedSeats: 0, seatTotal, addingTechnician: flag }));
        needs(0, 3, 4);
        expect((await press(seats === 4 ? 3 : 4)).status).toBe(409);
        expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
        expect((await press(seats)).status).toBe(200);
        expect(stripeMock.checkout.sessions.create.mock.calls[0][0].line_items[0].quantity).toBe(seats);
      },
    );

    it("a first order that outlived its hold closes nobody's link, and opens none", async () => {
      needs(0, 3);
      stripeMock.checkout.sessions.list.mockResolvedValue({
        data: [{ id: "cs_later_order", metadata: { sku: "TECHNICIAN_SEATS" } }],
      });
      hold.updateMany.mockResolvedValueOnce({ count: 0 });
      expect((await order(0, 3)).status).toBeGreaterThanOrEqual(500);
      expect(stripeMock.checkout.sessions.expire).not.toHaveBeenCalled();
      // And when it runs out while the old links are being closed.
      hold.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
      expect((await order(0, 3)).status).toBeGreaterThanOrEqual(500);
      expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
    });

    it.each([[-1], [1.5], ["2"], [null], [{}]])("rejects expectedUsed %j before touching Stripe", async (bad) => {
      const res = await POST(makeRequest({ addonKey: "TECHNICIAN_SEATS", expectedSeats: 1, seatTotal: 2, expectedUsed: bad }));
      expect(res.status).toBe(400);
      expect(syncRecurringAddonsFromStripe).not.toHaveBeenCalled();
    });

    it("charges nothing once the order has outlived its hold", async () => {
      paying(1);
      needs(1, 2);
      hold.updateMany.mockResolvedValueOnce({ count: 0 });
      expect((await order(1, 3)).status).toBeGreaterThanOrEqual(500);
      expect(charged()).toEqual([]);
    });

    it("keeps the hold when Stripe's answer is unclear, and frees it when Stripe refused", async () => {
      paying(1);
      needs(1, 2);
      stripeMock.subscriptions.update.mockRejectedValueOnce(Object.assign(new Error("timeout"), { type: "StripeConnectionError" }));
      hold.deleteMany.mockClear();
      expect((await order(1, 3)).status).toBeGreaterThanOrEqual(500);
      // Only the clearing of an expired hold at the start.
      expect(hold.deleteMany).toHaveBeenCalledTimes(1);
      stripeMock.subscriptions.update.mockRejectedValueOnce(Object.assign(new Error("declined"), { type: "StripeCardError" }));
      hold.deleteMany.mockClear();
      await order(1, 3);
      expect(hold.deleteMany).toHaveBeenCalledTimes(2);
    });

    it("tells a retry of an order that went through that it did, and charges nothing", async () => {
      stripeMock.subscriptions.retrieve.mockResolvedValue({});
      paying(3);
      needs(3, 1);
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: "sub_seats_1",
        status: "active",
        metadata: { lastSeatOrder: ORDER_NAME },
        // A later change made it five; that order still brought them to three.
        items: { data: [{ id: "si_1", quantity: 5 }] },
      });
      const res = await order(1, 3);
      // Marked as an earlier answer, so the page doesn't say a seat was just added.
      expect(res.headers.get("Idempotent-Replayed")).toBe("true");
      expect(await res.json()).toEqual({ updated: true, seats: 3 });
      expect(charged()).toEqual([]);
    });

    it("sells no seat to an owner with no business to count technicians in", async () => {
      vi.mocked(prisma.user.findUnique).mockResolvedValue({
        role: "ADMIN", subscriptionStatus: "ACTIVE", stripeCustomerId: null, organizationId: null,
      } as never);
      paying(1);
      expect((await order(1, 2)).status).toBe(409);
      expect(stripeMock.customers.create).not.toHaveBeenCalled();
      expect(charged()).toEqual([]);
    });

    it("opens a first checkout for the total shown, the new technician included", async () => {
      needs(0, 3);
      expect((await order(0, 4, true)).status).toBe(200);
      expect(stripeMock.checkout.sessions.create.mock.calls[0][0].line_items[0].quantity).toBe(4);
    });

    it("opens no checkout for an order drawn before the seats were cancelled", async () => {
      needs(0, 3);
      const res = await order(1, 4, true);
      expect(res.status).toBe(409);
      expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
      expect(stripeMock.checkout.sessions.expire).not.toHaveBeenCalled();
    });

    it.each([[0], [1.5], ["2"], [null]])("rejects seatTotal %j before touching Stripe", async (bad) => {
      const res = await POST(makeRequest({ addonKey: "TECHNICIAN_SEATS", seatTotal: bad }));
      expect(res.status).toBe(400);
      expect(stripeMock.subscriptions.retrieve).not.toHaveBeenCalled();
    });
  });

  it("J-09: a cancelled seat pack starts a fresh checkout", async () => {
    vi.mocked(prisma.featureEntitlement.findUnique).mockResolvedValue({
      active: false,
      stripeSubscriptionId: "sub_old",
    } as never);
    stripeMock.subscriptions.retrieve.mockResolvedValue({
      id: "sub_old",
      status: "canceled",
      items: { data: [{ id: "si_old", quantity: 1 }] },
    });

    const res = await POST(seatOrder());

    expect(res.status).toBe(200);
    expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
    expect(stripeMock.checkout.sessions.create).toHaveBeenCalledTimes(1);
  });

  it("J-09: a seat row still marked active over a cancelled Stripe subscription starts a fresh checkout", async () => {
    vi.mocked(prisma.featureEntitlement.findUnique).mockResolvedValue({
      active: true,
      stripeSubscriptionId: "sub_seats_canceled",
    } as never);
    stripeMock.subscriptions.retrieve.mockResolvedValue({
      id: "sub_seats_canceled",
      status: "canceled",
      items: { data: [{ id: "si_1", quantity: 2 }] },
    });

    const res = await POST(seatOrder());

    expect(res.status).toBe(200);
    expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
    expect(stripeMock.checkout.sessions.create).toHaveBeenCalledTimes(1);
  });

  it.each(["past_due", "unpaid", "paused", "incomplete"])(
    "J-09: a %s seat subscription that can still bill is neither replaced nor extended",
    async (status) => {
      vi.mocked(prisma.featureEntitlement.findUnique).mockResolvedValue({
        // past_due flips the row inactive while Stripe keeps billing.
        active: false,
        stripeSubscriptionId: "sub_seats_owing",
      } as never);
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: "sub_seats_owing",
        status,
        items: { data: [{ id: "si_1", quantity: 2 }] },
      });

      const res = await POST(seatOrder());

      expect(res.status).toBe(402);
      expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
      expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
    },
  );

  it.each(["TRIAL", "EXPIRED", "CANCELED", "PAST_DUE", null])(
    "a %s owner stays refused: 403 upgradeRequired, no Stripe or entitlement call",
    async (subscriptionStatus) => {
      vi.mocked(prisma.user.findUnique).mockResolvedValue({
        role: "ADMIN",
        subscriptionStatus,
        stripeCustomerId: "cus_1",
      } as never);
      const res = await POST(seatOrder());
      expect(res.status).toBe(403);
      expect((await res.json()).upgradeRequired).toBe(true);
      expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
      expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
      expect(applyRecurringAddonSubscription).not.toHaveBeenCalled();
      expect(ensureWorkspaceForUser).not.toHaveBeenCalled();
    },
  );

  it("a no-organisation technician is refused seat purchase from the database role", async () => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      role: "USER",
      subscriptionStatus: "ACTIVE",
      stripeCustomerId: "cus_1",
    } as never);
    const res = await POST(seatOrder());
    expect(res.status).toBe(403);
    expect(ensureWorkspaceForUser).not.toHaveBeenCalled();
    expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
  });

  describe("buying a seat during a trial", () => {
    const trial = (trialEndsAt: Date) => ({
      role: "ADMIN",
      subscriptionStatus: "TRIAL",
      trialEndsAt,
      stripeCustomerId: "cus_1",
      subscriptionId: null,
      organizationId: "org_1",
    });

    it("sells a technician seat on a current trial", async () => {
      vi.mocked(prisma.user.findUnique).mockResolvedValue(
        trial(new Date(Date.now() + 86_400_000)) as never,
      );
      const res = await POST(seatOrder());
      expect(res.status).toBe(200);
      expect(stripeMock.checkout.sessions.create).toHaveBeenCalledTimes(1);
    });

    it("takes the plan first once the trial has run out, even if not yet swept", async () => {
      vi.mocked(prisma.user.findUnique).mockResolvedValue(
        trial(new Date(Date.now() - 86_400_000)) as never,
      );
      const res = await POST(seatOrder());
      expect(res.status).toBe(403);
      expect((await res.json()).upgradeRequired).toBe(true);
      expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
    });

    it("still refuses every other add-on on a current trial", async () => {
      vi.mocked(prisma.user.findUnique).mockResolvedValue(
        trial(new Date(Date.now() + 86_400_000)) as never,
      );
      const res = await POST(makeRequest({ addonKey: "BOOKKEEPING" }));
      expect(res.status).toBe(403);
      expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
    });
  });

  it("stamps the workspace the seat count reads and never uses a membership", async () => {
    vi.mocked(getWorkspaceForUser).mockResolvedValue({
      id: "ws_other_business",
      name: "Someone else",
    });
    await POST(seatOrder());
    expect(ensureWorkspaceForUser).toHaveBeenCalledWith("u1");
    const arg = stripeMock.checkout.sessions.create.mock.calls[0][0];
    expect(arg.subscription_data.metadata.workspaceId).toBe("ws_9");
    expect(arg.metadata.workspaceId).toBe("ws_9");

    // The seat count reads through the same query the checkout just used.
    const checkoutQuery = vi.mocked(prisma.workspace.findFirst).mock.calls[0][0];
    const db = {
      organization: { findUnique: vi.fn(async () => ({ ownerId: "u1" })) },
      workspace: { findFirst: vi.fn(async () => ({ id: "ws_9" })) },
      featureEntitlement: { findUnique: vi.fn(async () => null) },
      user: {
        count: vi.fn(async () => 0),
        findUnique: vi.fn(async () => null),
      },
      foundingTrialEnrolment: { findFirst: vi.fn(async () => null) },
      userInvite: { count: vi.fn(async () => 0) },
    };
    const real = await vi.importActual<typeof import("@/lib/billing/technician-seats")>("@/lib/billing/technician-seats");
    await real.technicianSeatUsage(db as never, "org1");
    expect(db.workspace.findFirst.mock.calls[0][0]).toEqual(checkoutQuery);
  });

  it("a paid subscription the row missed takes the in-place path, not a second Checkout", async () => {
    vi.mocked(syncRecurringAddonsFromStripe).mockImplementationOnce(async () => {
      vi.mocked(prisma.featureEntitlement.findUnique).mockResolvedValue({
        active: true,
        stripeSubscriptionId: "sub_seats_1",
      } as never);
      return { examined: 1, granted: 1 };
    });
    stripeMock.subscriptions.retrieve.mockResolvedValue({
      id: "sub_seats_1",
      status: "active",
      items: { data: [{ id: "si_1", quantity: 1 }] },
    });
    stripeMock.subscriptions.update.mockResolvedValue({ id: "sub_seats_1" });

    const res = await POST(seatOrder(1));

    expect(await res.json()).toEqual({ updated: true, seats: 2 });
    expect(syncRecurringAddonsFromStripe).toHaveBeenCalledWith("cus_1");
    expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("a failed Stripe sync stops the purchase, so nothing can double-bill blind", async () => {
    vi.mocked(syncRecurringAddonsFromStripe).mockRejectedValueOnce(
      new Error("stripe down"),
    );
    const res = await POST(seatOrder());
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("expires only this customer's open seat sessions before minting a new one", async () => {
    stripeMock.checkout.sessions.list.mockResolvedValueOnce({
      data: [
        { id: "cs_seat_old", metadata: { sku: "TECHNICIAN_SEATS" } },
        { id: "cs_other", metadata: { sku: "BOOKKEEPING" } },
        { id: "cs_plan", metadata: {} },
      ],
    });
    await POST(seatOrder());
    expect(stripeMock.checkout.sessions.list).toHaveBeenCalledWith(
      expect.objectContaining({ customer: "cus_1", status: "open" }),
    );
    expect(stripeMock.checkout.sessions.expire.mock.calls).toEqual([
      ["cs_seat_old"],
    ]);
    expect(stripeMock.checkout.sessions.create).toHaveBeenCalledTimes(1);
  });

  describe("two clicks racing past the first list", () => {
    const seatSession = (id: string, created: number) => ({
      id,
      created,
      url: `https://stripe.test/${id}`,
      metadata: { sku: "TECHNICIAN_SEATS" },
    });

    it("an older rival is expired and this link is handed out", async () => {
      stripeMock.checkout.sessions.create.mockResolvedValue(seatSession("cs_b", 200));
      stripeMock.checkout.sessions.list
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({
          data: [seatSession("cs_a", 100), seatSession("cs_b", 200)],
        });
      const res = await POST(seatOrder());
      expect((await res.json()).url).toBe("https://stripe.test/cs_b");
      expect(stripeMock.checkout.sessions.expire.mock.calls).toEqual([["cs_a"]]);
    });

    it("a newer rival wins: this one is expired and it never hands out the rival's link, which may be for another seat count", async () => {
      stripeMock.checkout.sessions.create.mockResolvedValue(seatSession("cs_a", 100));
      stripeMock.checkout.sessions.list
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValueOnce({
          data: [seatSession("cs_a", 100), seatSession("cs_b", 200)],
        });
      const res = await POST(seatOrder());
      expect(res.status).toBe(409);
      expect(JSON.stringify(await res.json())).not.toContain("https://stripe.test/");
      expect(stripeMock.checkout.sessions.expire.mock.calls).toEqual([["cs_a"]]);
    });
  });

  it("a Stripe raise followed by a local write failure returns success with the seat count", async () => {
    vi.mocked(prisma.featureEntitlement.findUnique).mockResolvedValue({
      active: true,
      stripeSubscriptionId: "sub_seats_1",
    } as never);
    stripeMock.subscriptions.retrieve.mockResolvedValue({
      id: "sub_seats_1",
      status: "active",
      items: { data: [{ id: "si_1", quantity: 2 }] },
    });
    stripeMock.subscriptions.update.mockResolvedValue({ id: "sub_seats_1" });
    vi.mocked(applyRecurringAddonSubscription).mockRejectedValueOnce(
      new Error("db blip"),
    );
    const res = await POST(seatOrder(2));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ updated: true, seats: 3 });
  });

  it("an in-place raise records seat_granted", async () => {
    vi.mocked(prisma.featureEntitlement.findUnique).mockResolvedValue({
      active: true,
      stripeSubscriptionId: "sub_seats_1",
    } as never);
    stripeMock.subscriptions.retrieve.mockResolvedValue({
      id: "sub_seats_1",
      status: "active",
      items: { data: [{ id: "si_1", quantity: 2 }] },
    });
    stripeMock.subscriptions.update.mockResolvedValue({ id: "sub_seats_1" });
    await POST(seatOrder(2));
    expect(track).toHaveBeenCalledWith("u1", "seat_granted", expect.anything());
  });

  it("returnTo team-invite maps to the fixed paths and records the start", async () => {
    await POST(
      seatOrder(0, { returnTo: "team-invite" }),
    );
    const arg = stripeMock.checkout.sessions.create.mock.calls[0][0];
    expect(arg.success_url).toContain(
      "/dashboard/success?addon=TECHNICIAN_SEATS&next=team-invite&session_id={CHECKOUT_SESSION_ID}",
    );
    expect(arg.cancel_url).toContain(
      "/dashboard/team?invite=1&checkout=cancelled",
    );
    expect(track).toHaveBeenCalledWith(
      "u1",
      "seat_checkout_started",
      expect.anything(),
    );
  });

  it("an unset returnTo keeps today's URLs", async () => {
    await POST(seatOrder());
    const arg = stripeMock.checkout.sessions.create.mock.calls[0][0];
    expect(arg.success_url).not.toContain("next=");
    expect(arg.cancel_url).toContain("/billing/upgrade?cancelled=1");
  });

  it.each(["https://evil.test", "//evil.test", "/dashboard", ""])(
    "returnTo %j is refused with 400 and no Stripe call",
    async (returnTo) => {
      const res = await POST(
        makeRequest({ addonKey: "TECHNICIAN_SEATS", returnTo }),
      );
      expect(res.status).toBe(400);
      expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
    },
  );

  describe("RA-8665: no workspace to land on is refused before Stripe", () => {
    beforeEach(() => {
      // No Stripe customer yet, so a late refusal would leave one behind.
      vi.mocked(prisma.user.findUnique).mockResolvedValue({
        role: "ADMIN",
        subscriptionStatus: "ACTIVE",
        stripeCustomerId: null,
        email: "owner@example.com",
      } as never);
      // The owner's only workspace is SUSPENDED: no READY one exists.
      vi.mocked(prisma.workspace.findFirst).mockImplementation((async (args: {
        where: { status?: string };
      }) =>
        args.where.status === "READY"
          ? null
          : { id: "ws_s", status: "SUSPENDED" }) as never);
    });

    it("RA-8665: a seat for an owner whose only workspace is SUSPENDED answers 404 and creates no Stripe customer", async () => {
      const res = await POST(seatOrder());
      expect(res.status).toBe(404);
      expect(JSON.stringify(await res.json())).toContain("No workspace found for this account");
      expect(stripeMock.customers.create).not.toHaveBeenCalled();
      expect(prisma.user.updateMany).not.toHaveBeenCalled();
      expect(ensureWorkspaceForUser).not.toHaveBeenCalled();
      expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
    });

    it("RA-8665: a flat pack with no workspace answers 404 and creates no Stripe customer", async () => {
      vi.mocked(getWorkspaceForUser).mockResolvedValue(null);
      const res = await POST(makeRequest({ addonKey: "FLOORPLAN_UNDERLAY" }));
      expect(res.status).toBe(404);
      expect(stripeMock.customers.create).not.toHaveBeenCalled();
      expect(prisma.user.updateMany).not.toHaveBeenCalled();
      expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
    });
  });
});
