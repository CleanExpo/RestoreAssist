/**
 * RA-8708 — the nightly Stripe check catches the customers whose "subscription
 * deleted" webhook was missed. When it ends their plan it must tell them, once,
 * and the webhook arriving afterwards must not tell them again.
 *
 * Runs the real reconcileStripe and the real webhook route against the
 * in-memory doubles in plan-end-doubles.ts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/prisma", async () => {
  const { prismaDouble } = await import("@/lib/billing/__tests__/plan-end-doubles");
  return { prisma: prismaDouble() };
});
vi.mock("@/lib/stripe", async () => {
  const { stripeDouble } = await import("@/lib/billing/__tests__/plan-end-doubles");
  return { stripe: stripeDouble(vi.fn()) };
});
vi.mock("@/lib/email-delivery-ledger", async () => {
  const { ledgerDouble } = await import("@/lib/billing/__tests__/plan-end-doubles");
  return ledgerDouble();
});
vi.mock("@/lib/notifications", async () => {
  const { notificationsDouble } = await import(
    "@/lib/billing/__tests__/plan-end-doubles"
  );
  return notificationsDouble();
});
vi.mock("@/lib/email", () => ({
  sendSubscriptionActivatedEmail: vi.fn(async () => {}),
  sendSubscriptionCancelledEmail: vi.fn(async () => {}),
  sendPaymentFailedEmail: vi.fn(async () => {}),
}));
vi.mock("@/lib/observability", () => ({ reportError: vi.fn() }));
vi.mock("next/headers", () => ({
  headers: vi.fn().mockResolvedValue(new Map([["stripe-signature", "sig"]])),
}));
process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_secret";

import { reconcileStripe } from "../reconcile-stripe";
import { POST } from "@/app/api/webhooks/stripe/route";
import { stripe } from "@/lib/stripe";
import { PRICING_CONFIG } from "@/lib/pricing";
import {
  state,
  resetState,
  sendsFor,
} from "@/lib/billing/__tests__/plan-end-doubles";

type Row = Record<string, any>;

function seedUser(over: Row = {}): Row {
  const row: Row = {
    id: "u1",
    email: "holder@example.test",
    name: "Holder",
    stripeCustomerId: "cus_1",
    subscriptionId: "sub_base",
    subscriptionStatus: "ACTIVE",
    subscriptionPlan: "Monthly Plan",
    subscriptionEndsAt: null,
    lifetimeAccess: false,
    ...over,
  };
  state.users.push(row);
  return row;
}

function stripeHolds(id: string, status: string): void {
  state.stripe.set(id, {
    id,
    status,
    customer: "cus_1",
    metadata: { userId: "u1" },
    items: { data: [{ price: { id: PRICING_CONFIG.prices.monthly } }] },
  });
}

async function deliverDeleted(id: string): Promise<number> {
  const event = {
    id: `evt_deleted_${id}`,
    type: "customer.subscription.deleted",
    data: {
      object: {
        id,
        status: "canceled",
        customer: "cus_1",
        metadata: { userId: "u1" },
        items: { data: [{ price: { id: PRICING_CONFIG.prices.monthly } }] },
      },
    },
  };
  vi.mocked(stripe.webhooks.constructEvent).mockReturnValue(event as never);
  const res = await POST(
    new NextRequest("http://localhost/api/webhooks/stripe", {
      method: "POST",
      body: "{}",
      headers: { "stripe-signature": "sig" },
    }),
  );
  return res.status;
}

beforeEach(() => {
  resetState();
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("RA-8708: the nightly Stripe check tells the holder once", () => {
  it("Stripe reads the subscription cancelled: one email and one notice", async () => {
    const user = seedUser();
    stripeHolds("sub_base", "canceled");

    await reconcileStripe();

    expect(user.subscriptionStatus).toBe("CANCELED");
    expect(sendsFor("subscription-ended:sub_base")).toBe(1);
    expect([...state.notices]).toEqual(["subscription-ended-sub_base"]);
  });

  it("Stripe no longer knows the subscription: one email and one notice", async () => {
    const user = seedUser();

    await reconcileStripe();

    expect(user.subscriptionStatus).toBe("CANCELED");
    expect(sendsFor("subscription-ended:sub_base")).toBe(1);
    expect([...state.notices]).toEqual(["subscription-ended-sub_base"]);
  });

  it("the webhook arriving after the check sends nothing more", async () => {
    seedUser();
    stripeHolds("sub_base", "canceled");
    await reconcileStripe();

    expect(await deliverDeleted("sub_base")).toBe(200);

    expect(sendsFor("subscription-ended:sub_base")).toBe(1);
    expect(state.notices.size).toBe(1);
  });

  it("a running subscription is left alone and nobody is told", async () => {
    const user = seedUser();
    stripeHolds("sub_base", "active");

    await reconcileStripe();

    expect(user.subscriptionStatus).toBe("ACTIVE");
    expect(state.ledger.size).toBe(0);
    expect(state.notices.size).toBe(0);
  });

  it("lifetime access outlives the plan held before it, and gets no base-plan words", async () => {
    const user = seedUser({ lifetimeAccess: true });
    stripeHolds("sub_base", "canceled");

    await reconcileStripe();

    expect(user.subscriptionStatus).toBe("ACTIVE");
    expect(state.notices.size).toBe(0);
    expect(sendsFor("subscription-ended:sub_base")).toBe(0);
  });
});
