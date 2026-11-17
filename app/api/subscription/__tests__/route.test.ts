/**
 * RA-6968/6967 — GET /api/subscription reads the billing period from the
 * SubscriptionItem (dahlia) and never fabricates a now()+30d renewal date.
 *
 *   present — item-level current_period_end/start are surfaced + persisted.
 *   absent  — when Stripe omits them the stored dates are left untouched
 *             (no fabricated subscriptionEndsAt/nextBillingDate/lastBillingDate).
 *
 * Stripe, next-auth and Prisma are mocked.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

const stripeMock = vi.hoisted(() => ({
  subscriptions: { retrieve: vi.fn() },
  prices: { retrieve: vi.fn() },
}));
vi.mock("@/lib/stripe", () => ({ stripe: stripeMock }));

vi.mock("@/lib/prisma", () => ({
  prisma: { user: { findUnique: vi.fn(), update: vi.fn() } },
}));

import { GET } from "../route";
import { getServerSession } from "next-auth";
import { prisma } from "@/lib/prisma";
import { PRICING_CONFIG } from "@/lib/pricing";

function makeRequest() {
  return new NextRequest("http://localhost/api/subscription", {
    method: "GET",
  });
}

const dbUser = {
  subscriptionStatus: "ACTIVE",
  subscriptionPlan: "Monthly Plan",
  subscriptionId: "sub_1",
  stripeCustomerId: "cus_1",
  trialEndsAt: null,
  subscriptionEndsAt: new Date(0),
  creditsRemaining: 5,
  totalCreditsUsed: 0,
  lastBillingDate: new Date(0),
  nextBillingDate: new Date(0),
};

describe("GET /api/subscription — dahlia dates (RA-6968/6967)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getServerSession).mockResolvedValue({
      user: { id: "u1", email: "owner@example.com" },
    } as never);
    vi.mocked(prisma.user.findUnique).mockResolvedValue(dbUser as never);
    vi.mocked(prisma.user.update).mockResolvedValue({} as never);
    stripeMock.prices.retrieve.mockResolvedValue({
      id: "price_1",
      nickname: "Monthly",
      unit_amount: 2900,
      currency: "aud",
      recurring: { interval: "month" },
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("reads current_period_end/start from items.data and persists them", async () => {
    stripeMock.subscriptions.retrieve.mockResolvedValue({
      id: "sub_1",
      status: "active",
      cancel_at_period_end: false,
      items: {
        data: [
          {
            price: { id: "price_1" },
            current_period_end: 2_000_000_000,
            current_period_start: 1_990_000_000,
          },
        ],
      },
    });

    const res = await GET(makeRequest());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.subscription.currentPeriodEnd).toBe(2_000_000_000);
    expect(body.subscription.currentPeriodStart).toBe(1_990_000_000);

    const data = vi.mocked(prisma.user.update).mock.calls[0][0].data as any;
    expect(data.subscriptionEndsAt).toEqual(new Date(2_000_000_000 * 1000));
    expect(data.nextBillingDate).toEqual(new Date(2_000_000_000 * 1000));
    expect(data.lastBillingDate).toEqual(new Date(1_990_000_000 * 1000));
  });

  it("never syncs ACTIVE or credits from a stored subscription that names another user", async () => {
    stripeMock.subscriptions.retrieve.mockResolvedValue({
      id: "sub_1",
      status: "active",
      metadata: { userId: "u2" },
      cancel_at_period_end: false,
      items: { data: [{ price: { id: "price_1" }, current_period_end: 2_000_000_000 }] },
    });
    expect((await GET(makeRequest())).status).toBe(200);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it("syncs an owned trialing BASE plan (Founding Trial early upgrade) as ACTIVE, never EXPIRED", async () => {
    stripeMock.subscriptions.retrieve.mockResolvedValue({
      id: "sub_1",
      status: "trialing",
      metadata: { userId: "u1" },
      cancel_at_period_end: false,
      items: { data: [{ price: { id: PRICING_CONFIG.prices.monthly }, current_period_end: 2_000_000_000 }] },
    });
    expect((await GET(makeRequest())).status).toBe(200);
    const data = vi.mocked(prisma.user.update).mock.calls[0][0].data as any;
    expect(data.subscriptionStatus).toBe("ACTIVE");
    expect(data.creditsRemaining).toBe(999999);
  });

  it("does not treat a trialing subscription to some other price as a live base plan", async () => {
    stripeMock.subscriptions.retrieve.mockResolvedValue({
      id: "sub_1",
      status: "trialing",
      metadata: { userId: "u1" },
      cancel_at_period_end: false,
      items: { data: [{ price: { id: "price_addon_not_base" }, current_period_end: 2_000_000_000 }] },
    });
    expect((await GET(makeRequest())).status).toBe(200);
    const data = vi.mocked(prisma.user.update).mock.calls[0][0].data as any;
    expect(data.subscriptionStatus).not.toBe("ACTIVE");
    expect(data.creditsRemaining).toBe(5);
  });

  // RA-8431: the webhook maps `unpaid` to PAST_DUE (fix-your-card paywall); the
  // dashboard sync used to rewrite it to EXPIRED on every load.
  it("syncs an unpaid subscription as PAST_DUE, never EXPIRED", async () => {
    stripeMock.subscriptions.retrieve.mockResolvedValue({
      id: "sub_1",
      status: "unpaid",
      metadata: { userId: "u1" },
      cancel_at_period_end: false,
      items: { data: [{ price: { id: PRICING_CONFIG.prices.monthly }, current_period_end: 2_000_000_000 }] },
    });
    expect((await GET(makeRequest())).status).toBe(200);
    const data = vi.mocked(prisma.user.update).mock.calls[0][0].data as any;
    expect(data.subscriptionStatus).toBe("PAST_DUE");
    expect(data.creditsRemaining).toBe(5);
  });

  it.each(["incomplete", "paused"])(
    "leaves the stored status alone for %s (no EXPIRED rewrite)",
    async (status) => {
      stripeMock.subscriptions.retrieve.mockResolvedValue({
        id: "sub_1",
        status,
        metadata: { userId: "u1" },
        cancel_at_period_end: false,
        items: { data: [{ price: { id: PRICING_CONFIG.prices.monthly }, current_period_end: 2_000_000_000 }] },
      });
      expect((await GET(makeRequest())).status).toBe(200);
      const data = vi.mocked(prisma.user.update).mock.calls[0][0].data as any;
      expect(data.subscriptionStatus).toBeUndefined();
    },
  );

  it("does NOT fabricate dates when Stripe omits the item period", async () => {
    stripeMock.subscriptions.retrieve.mockResolvedValue({
      id: "sub_1",
      status: "active",
      cancel_at_period_end: false,
      items: {
        data: [
          {
            price: { id: "price_1" },
            // current_period_end / current_period_start intentionally absent.
          },
        ],
      },
    });

    const res = await GET(makeRequest());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.subscription.currentPeriodEnd).toBeNull();
    expect(body.subscription.currentPeriodStart).toBeNull();

    // Stored dates must be left untouched — no now()+30d fabrication.
    const data = vi.mocked(prisma.user.update).mock.calls[0][0].data as any;
    expect(data.subscriptionEndsAt).toBeUndefined();
    expect(data.nextBillingDate).toBeUndefined();
    expect(data.lastBillingDate).toBeUndefined();
  });
});

describe("GET /api/subscription — local Monthly Plan grant (no Stripe sub)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getServerSession).mockResolvedValue({
      user: { id: "u1", email: "owner@example.com" },
    } as never);
  });

  it("returns $99 AUD Monthly Plan for ACTIVE ops upgrades without subscriptionId", async () => {
    const periodStart = new Date("2026-08-01T00:00:00.000Z");
    const periodEnd = new Date("2026-09-01T00:00:00.000Z");
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      subscriptionStatus: "ACTIVE",
      subscriptionPlan: "Monthly Plan",
      subscriptionId: null,
      stripeCustomerId: null,
      trialEndsAt: null,
      subscriptionEndsAt: periodEnd,
      creditsRemaining: 60,
      totalCreditsUsed: 0,
      lastBillingDate: periodStart,
      nextBillingDate: periodEnd,
    } as never);

    const res = await GET(makeRequest());
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.subscription).toMatchObject({
      status: "active",
      cancelAtPeriodEnd: false,
      plan: {
        name: PRICING_CONFIG.pricing.monthly.name,
        amount: Math.round(PRICING_CONFIG.pricing.monthly.amount * 100),
        currency: "aud",
        interval: "month",
      },
    });
    expect(body.subscription.plan.amount).toBe(9900);
    expect(stripeMock.subscriptions.retrieve).not.toHaveBeenCalled();
  });

  it("does not read a CANCELED row as a scheduled cancel (RA-8430)", async () => {
    // CANCELED now means Stripe really ended the plan; a scheduled cancel
    // keeps ACTIVE. The fallback has no stored flag, so it must not claim
    // "cancels at period end" for a plan that has already ended.
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      subscriptionStatus: "CANCELED",
      subscriptionPlan: "Monthly Plan",
      subscriptionId: null,
      stripeCustomerId: null,
      trialEndsAt: null,
      subscriptionEndsAt: null,
      creditsRemaining: 0,
      totalCreditsUsed: 0,
      lastBillingDate: null,
      nextBillingDate: null,
    } as never);

    const res = await GET(makeRequest());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.subscription).toMatchObject({
      status: "canceled",
      cancelAtPeriodEnd: false,
    });
  });
});
