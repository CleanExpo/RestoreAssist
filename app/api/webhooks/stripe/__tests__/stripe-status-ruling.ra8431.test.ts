/**
 * RA-8431 — owner ruling 05/12/2026: a base subscription that Stripe reports as
 * unpaid, incomplete or paused expires the account that holds it.
 *
 * - each of the three expires a live account, recorded as TIER_CHANGED with the
 *   Stripe status in the payload;
 * - a later `active` restores an account expired this way (named owner or a
 *   subscription naming nobody), and never another owner's holder;
 * - an add-on subscription in one of these states never reaches the base plan:
 *   the webhook hands it to the add-on entitlement before the base handler.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const { recordSubscriptionEvent } = vi.hoisted(() => ({
  recordSubscriptionEvent: vi.fn(async () => ({ kind: "recorded" })),
}));

vi.mock("@/lib/prisma", () => {
  const client: Record<string, unknown> = {
    subscriptionEvent: { findUnique: vi.fn(async (): Promise<unknown> => null), findMany: vi.fn(async () => []) },
    user: { findFirst: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    stripeWebhookEvent: {
      create: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
  };
  client.$transaction = (work: (tx: unknown) => unknown) => work(client);
  return { prisma: client };
});
vi.mock("@/lib/stripe", async () => {
  const { eventsAsDelivered } = await import(
    "@/lib/billing/__tests__/stripe-events-double"
  );
  const constructEvent = vi.fn();
  return {
    stripe: {
      webhooks: { constructEvent },
      subscriptions: { retrieve: vi.fn() },
      events: eventsAsDelivered(constructEvent),
    },
  };
});
vi.mock("next/headers", () => ({
  headers: vi.fn().mockResolvedValue(new Map([["stripe-signature", "sig"]])),
}));
vi.mock("@/lib/billing/subscription-event", () => ({ recordSubscriptionEvent }));
process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_secret";

import { POST, handleSubscriptionUpdated } from "../route";
import { prisma } from "@/lib/prisma";
import { stripe } from "@/lib/stripe";
import { BOOKKEEPING_ADDON_SUBSCRIPTION_TYPE } from "@/lib/billing/bookkeeping-addon";

// Stripe holds the subscription as the event shows it.
function updated(status: string, metadata: Record<string, string> = {}) {
  const object = {
    id: "sub_x",
    status,
    metadata,
    items: { data: [{ current_period_end: 2_000_000_000, price: { id: "price_plan" } }] },
  };
  vi.mocked(stripe.subscriptions.retrieve).mockResolvedValue(object as never);
  return {
    id: `evt_${status}`,
    type: "customer.subscription.updated",
    data: { object },
  };
}

function holder(subscriptionStatus: string) {
  vi.mocked(prisma.user.findFirst).mockResolvedValue({
    id: "u1",
    subscriptionStatus,
    subscriptionEndsAt: null,
  } as never);
}

function writtenStatus(): unknown {
  const call = vi.mocked(prisma.user.update).mock.calls[0]?.[0] as
    | { data: { subscriptionStatus?: unknown } }
    | undefined;
  return call?.data.subscriptionStatus;
}

describe("RA-8431 ruling: unpaid, incomplete and paused expire the account", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it.each(["unpaid", "incomplete", "paused"])(
    "%s expires an ACTIVE account and records the Stripe status",
    async (status) => {
      holder("ACTIVE");
      await handleSubscriptionUpdated(updated(status) as never);
      expect(writtenStatus()).toBe("EXPIRED");
      expect(recordSubscriptionEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: "u1",
          eventType: "TIER_CHANGED",
          payload: expect.objectContaining({ stripeStatus: status, previousStatus: "ACTIVE", status: "EXPIRED" }),
        }),
        expect.anything(),
      );
    },
  );

  it.each(["unpaid", "incomplete", "paused"])(
    "%s also expires a PAST_DUE account (a renewal that kept failing)",
    async (status) => {
      holder("PAST_DUE");
      await handleSubscriptionUpdated(updated(status) as never);
      expect(writtenStatus()).toBe("EXPIRED");
    },
  );

  it.each([
    ["named owner", { userId: "u1" }],
    ["a subscription naming nobody", {}],
  ])("a later active restores an expired account (%s)", async (_n, metadata) => {
    holder("EXPIRED");
    await handleSubscriptionUpdated(updated("active", metadata) as never);
    expect(writtenStatus()).toBe("ACTIVE");
  });

  it("a later active never restores a holder the subscription names another owner for", async () => {
    holder("EXPIRED");
    await handleSubscriptionUpdated(updated("active", { userId: "u2" }) as never);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it("an already expired account's status is not written again", async () => {
    holder("EXPIRED");
    await handleSubscriptionUpdated(updated("unpaid") as never);
    // Its dates are brought up to date, in one write that says nothing else.
    expect(prisma.user.update).toHaveBeenCalledTimes(1);
    const [{ data }] = vi.mocked(prisma.user.update).mock.calls[0];
    expect(data).not.toHaveProperty("subscriptionStatus");
    expect(data).not.toHaveProperty("creditsRemaining");
    expect(data).not.toHaveProperty("monthlyReportsUsed");
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
    expect(recordSubscriptionEvent).not.toHaveBeenCalled();
  });

  it.each(["unpaid", "incomplete", "paused"])(
    "an add-on subscription that is %s never reaches the base plan",
    async (status) => {
      expect(BOOKKEEPING_ADDON_SUBSCRIPTION_TYPE).toBeTruthy();
      const event = updated(status, { type: BOOKKEEPING_ADDON_SUBSCRIPTION_TYPE });
      vi.mocked(stripe.webhooks.constructEvent).mockReturnValue(event as never);
      const res = await POST(
        new NextRequest("http://localhost/api/webhooks/stripe", {
          method: "POST",
          body: "{}",
          headers: { "stripe-signature": "sig" },
        }),
      );
      expect(res.status).toBe(200);
      expect(prisma.user.findFirst).not.toHaveBeenCalled();
      expect(prisma.user.update).not.toHaveBeenCalled();
      expect(prisma.user.updateMany).not.toHaveBeenCalled();
    },
  );
});
