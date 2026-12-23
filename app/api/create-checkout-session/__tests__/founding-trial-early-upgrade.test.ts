/**
 * Founding Trial early upgrade — founder decision 02/10/2026 (product-readiness FT-R3).
 *
 * A founding customer was promised the base plan free for 90 days, then $99/month.
 * If they subscribe before day 90, the first charge must land when the free days
 * end: Checkout carries subscription_data.trial_end = User.trialEndsAt. A normal
 * (non-founding) trial user keeps today's behaviour, and a founding trial ending
 * inside Stripe's 48-hour minimum is charged at checkout rather than refused.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest, NextResponse } from "next/server";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/csrf", () => ({ validateCsrf: vi.fn(() => null) }));
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: vi.fn(async () => null),
}));
vi.mock("@/lib/ios-billing-guard", () => ({
  rejectIfIOSCapacitor: vi.fn(() => null),
}));
vi.mock("@/lib/idempotency", () => ({
  forgetIdempotentResponse: vi.fn(async () => undefined),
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
  checkout: { sessions: { create: vi.fn(), expire: vi.fn(), retrieve: vi.fn() } },
  prices: { create: vi.fn(), retrieve: vi.fn() },
  products: { update: vi.fn() },
  subscriptions: { list: vi.fn() },
  billingPortal: { sessions: { create: vi.fn() } },
}));
vi.mock("@/lib/stripe", () => ({ stripe: stripeMock }));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: vi.fn(), update: vi.fn() },
    featureEntitlement: { findFirst: vi.fn() },
    workspace: { findMany: vi.fn() },
    idempotencyRecord: { findFirst: vi.fn() },
    subscriptionEvent: { findFirst: vi.fn(async () => null) },
  },
}));

import { POST } from "../route";
import { getServerSession } from "next-auth";
import { prisma } from "@/lib/prisma";
import { forgetIdempotentResponse, withIdempotency } from "@/lib/idempotency";
import { PRICING_CONFIG } from "@/lib/pricing";
import { COMPLIMENTARY_PRICE_ID } from "@/lib/billing/founding-trial-grant";

const DAY = 24 * 60 * 60 * 1000;

function makeRequest() {
  return new NextRequest("http://localhost/api/create-checkout-session", {
    method: "POST",
    body: JSON.stringify({ plan: "monthly" }),
    headers: { "content-type": "application/json" },
  });
}

function setUser(trialEndsAt: Date | null, founding: boolean) {
  vi.mocked(prisma.user.findUnique).mockResolvedValue({
    stripeCustomerId: "cus_123",
    subscriptionStatus: "TRIAL",
    trialEndsAt,
    organization: { country: "AU" },
  } as never);
  // Only a query that asks for the complimentary founding marker finds the row,
  // so an implementation that ignores the marker cannot pass the negative case.
  vi.mocked(prisma.featureEntitlement.findFirst).mockImplementation((async (
    args: { where?: { stripePriceId?: string } } = {},
  ) =>
    founding && args.where?.stripePriceId === COMPLIMENTARY_PRICE_ID
      ? { id: "fe_1" }
      : null) as never);
}

function sessionArgs() {
  return stripeMock.checkout.sessions.create.mock.calls[0][0];
}

describe("POST /api/create-checkout-session — founding trial early upgrade", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getServerSession).mockResolvedValue({
      user: { id: "u1", email: "owner@example.com", name: "Owner" },
    } as never);
    vi.mocked(prisma.workspace.findMany).mockResolvedValue([{ id: "ws_1" }] as never);
    vi.mocked(prisma.idempotencyRecord.findFirst).mockReset().mockResolvedValue(null);
    stripeMock.checkout.sessions.expire.mockResolvedValue({});
    stripeMock.subscriptions.list.mockResolvedValue({ data: [] });
    stripeMock.prices.retrieve.mockResolvedValue({
      id: PRICING_CONFIG.prices.monthly,
      currency: "aud",
      unit_amount: 9900,
      product: { id: "prod_monthly", statement_descriptor: "RESTOREASSIST" },
    });
    stripeMock.products.update.mockResolvedValue({ id: "prod_monthly" });
    stripeMock.checkout.sessions.create.mockResolvedValue({
      id: "cs_test_123",
      url: "https://stripe.test/cs_123",
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("charges a founding customer on day 90, not on the upgrade day", async () => {
    const trialEndsAt = new Date(Date.now() + 40 * DAY);
    setUser(trialEndsAt, true);
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(sessionArgs().subscription_data.trial_end).toBe(
      Math.floor(trialEndsAt.getTime() / 1000),
    );
  });

  it("charges on day 90 when the business pays for every add-on, so holds no free one", async () => {
    const trialEndsAt = new Date(Date.now() + 40 * DAY);
    setUser(trialEndsAt, false);
    // Once for the first read, once for the check after the session exists.
    vi.mocked(prisma.subscriptionEvent.findFirst)
      .mockResolvedValueOnce({ id: "ev_1" } as never)
      .mockResolvedValueOnce({ id: "ev_1" } as never);
    expect((await POST(makeRequest())).status).toBe(200);
    expect(sessionArgs().subscription_data.trial_end).toBe(
      Math.floor(trialEndsAt.getTime() / 1000),
    );
    expect(prisma.subscriptionEvent.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: "u1", eventType: "FOUNDING_TRIAL_GRANTED" },
      }),
    );
  });

  it("leaves a normal trial user's checkout unchanged", async () => {
    setUser(new Date(Date.now() + 40 * DAY), false);
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(sessionArgs().subscription_data.trial_end).toBeUndefined();
  });

  it("does not send a trial_end inside Stripe's 48-hour minimum", async () => {
    setUser(new Date(Date.now() + 24 * 60 * 60 * 1000), true);
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(sessionArgs().subscription_data.trial_end).toBeUndefined();
  });

  const hold = { id: "hold_1" } as never;
  async function expectWithheld(res: Response) {
    expect(res.status).toBe(409);
    // Not saved, so a retry with the same key is checked again.
    expect(res.headers.get("X-RestoreAssist-Idempotency-No-Cache")).toBe("true");
    expect(JSON.stringify(await res.json())).not.toContain("stripe.test");
  }

  it("creates no session while a grant is being checked", async () => {
    setUser(new Date(Date.now() + 10 * DAY), false);
    vi.mocked(prisma.idempotencyRecord.findFirst).mockResolvedValue(hold);
    await expectWithheld(await POST(makeRequest()));
    expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
    // Answered before the saved reply, so an earlier link is not replayed.
    expect(withIdempotency).not.toHaveBeenCalled();
    expect(prisma.idempotencyRecord.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          cacheKey: { in: ["founding-trial-grant:ws_1"] },
        }),
      }),
    );
  });

  it("withholds the link when a grant starts while the session is created", async () => {
    setUser(new Date(Date.now() + 10 * DAY), false);
    vi.mocked(prisma.idempotencyRecord.findFirst)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(hold);
    await expectWithheld(await POST(makeRequest()));
    expect(stripeMock.checkout.sessions.expire).toHaveBeenCalledWith("cs_test_123");
  });

  it("withholds a saved link when a grant starts while the retry is answered", async () => {
    stripeMock.checkout.sessions.retrieve.mockResolvedValue({ status: "open", metadata: {} });
    vi.mocked(prisma.idempotencyRecord.findFirst)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(hold);
    vi.mocked(withIdempotency).mockResolvedValueOnce(
      NextResponse.json({ sessionId: "cs_saved", url: "https://stripe.test/saved" }),
    );
    await expectWithheld(await POST(makeRequest()));
    expect(stripeMock.checkout.sessions.expire).toHaveBeenCalledWith("cs_saved");
    // The closed link must not be what the next retry gets.
    expect(forgetIdempotentResponse).toHaveBeenCalledTimes(1);
  });

  it("withholds the link when a plain trial's end date moves while the session is created", async () => {
    setUser(new Date(Date.now() + 10 * DAY), false);
    stripeMock.checkout.sessions.create.mockImplementation(async () => {
      setUser(new Date(Date.now() + 20 * DAY), false);
      return { id: "cs_test_123", url: "https://stripe.test/cs_123" };
    });
    await expectWithheld(await POST(makeRequest()));
  });

  it("withholds the link when a grant lands while the session is created, even if Stripe cannot expire it", async () => {
    setUser(new Date(Date.now() + 10 * DAY), false);
    stripeMock.checkout.sessions.create.mockImplementation(async () => {
      setUser(new Date(Date.now() + 90 * DAY), true);
      return { id: "cs_test_123", url: "https://stripe.test/cs_123" };
    });
    stripeMock.checkout.sessions.expire.mockRejectedValue(new Error("down"));
    await expectWithheld(await POST(makeRequest()));
    expect(sessionArgs().subscription_data.trial_end).toBeUndefined();
  });
});
