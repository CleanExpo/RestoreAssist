/**
 * Stripe is asked, a renewal is written while it answers, and then the older
 * answer comes back. Whoever asked, the renewal stays. Against a real database;
 * Stripe and the emails are stand-ins. Runs when DATABASE_URL is set.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type Stripe from "stripe";

const { signedIn, retrieve, list, session, receipt } = vi.hoisted(() => ({
  signedIn: vi.fn(),
  retrieve: vi.fn(),
  list: vi.fn(),
  session: vi.fn(),
  receipt: vi.fn(),
}));
vi.mock("next-auth", () => ({ getServerSession: signedIn }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: vi.fn(async () => null) }));
vi.mock("@/lib/email", async (original) => ({
  ...(await original<typeof import("@/lib/email")>()),
  sendSubscriptionActivatedEmail: receipt,
}));
vi.mock("@/lib/stripe", async (original) => ({
  ...(await original<typeof import("@/lib/stripe")>()),
  stripe: {
    subscriptions: { retrieve, list },
    checkout: { sessions: { retrieve: session } },
    customers: { list: vi.fn(async () => ({ data: [] })) },
    prices: { retrieve: vi.fn(async () => ({ nickname: null, unit_amount: 9900, currency: "aud", recurring: { interval: "month" } })) },
  },
}));

import { POST as checkActive } from "@/app/api/check-active-subscription/route";
import { GET as subscriptionPage } from "@/app/api/subscription/route";
import { POST as verify } from "@/app/api/verify-subscription/route";
import { handleCheckoutCompleted, handleSubscriptionUpdated } from "@/app/api/webhooks/stripe/route";
import { prisma } from "@/lib/prisma";
import { PRICING_CONFIG } from "@/lib/pricing";

const HAS_DB = !!process.env.DATABASE_URL;
const S = `order-${Date.now().toString(36)}`;
const DAY = 86_400;
const OLD_END = 1_800_000_000;
const RENEWED_END = OLD_END + 30 * DAY;
const date = (seconds: number) => new Date(seconds * 1000);

describe.skipIf(!HAS_DB)("an older answer from Stripe and a renewal", () => {
  const userIds: string[] = [];
  let count = 0;

  async function account(data: Record<string, unknown> = {}) {
    count += 1;
    const sub = `sub_${S}_${count}`;
    const user = await prisma.user.create({
      data: {
        email: `${S}-${count}@test.local`,
        subscriptionId: sub,
        subscriptionStatus: "ACTIVE",
        subscriptionPlan: "Monthly Plan",
        subscriptionEndsAt: date(OLD_END),
        nextBillingDate: date(OLD_END),
        stripeCustomerId: `cus_${S}_${count}`,
        ...data,
      },
      select: { id: true, email: true, stripeCustomerId: true },
    });
    userIds.push(user.id);
    signedIn.mockResolvedValue({ user: { id: user.id, email: user.email } });
    return { ...user, sub };
  }
  type Account = Awaited<ReturnType<typeof account>>;

  const says = (who: Account, end: number | null, more: Record<string, unknown> = {}) =>
    ({
      id: who.sub,
      customer: who.stripeCustomerId,
      status: "active",
      created: 1,
      cancel_at_period_end: false,
      metadata: { userId: who.id },
      items: {
        data: [
          {
            price: { id: PRICING_CONFIG.prices.monthly, recurring: { interval: "month" } },
            ...(end === null ? {} : { current_period_end: end, current_period_start: end - 30 * DAY }),
          },
        ],
      },
      ...more,
    }) as unknown as Stripe.Subscription;

  const renew = (who: Account) =>
    prisma.user.update({
      where: { id: who.id },
      data: { subscriptionEndsAt: date(RENEWED_END), nextBillingDate: date(RENEWED_END) },
      select: { id: true },
    });
  const now = (who: Account) =>
    prisma.user.findUniqueOrThrow({
      where: { id: who.id },
      select: {
        subscriptionId: true,
        subscriptionStatus: true,
        subscriptionEndsAt: true,
        nextBillingDate: true,
        addonReports: true,
        signupBonusApplied: true,
      },
    });
  const request = (path: string, body?: unknown) =>
    new NextRequest(`http://localhost${path}`, body ? { method: "POST", body: JSON.stringify(body) } : { method: body === undefined ? "GET" : "POST" });
  const paid = (who: Account) => ({
    id: `cs_${who.sub}`,
    mode: "subscription",
    status: "complete",
    payment_status: "paid",
    amount_total: 9900,
    currency: "aud",
    customer: who.stripeCustomerId,
    subscription: who.sub,
    metadata: { userId: who.id },
  });

  beforeEach(() => {
    vi.resetAllMocks();
    receipt.mockResolvedValue(undefined);
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterAll(async () => {
    await prisma.notification.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.subscriptionEvent.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  it("the subscription page asks again, and shows and keeps the renewal", async () => {
    const who = await account();
    retrieve.mockImplementationOnce(async () => {
      await renew(who);
      return says(who, OLD_END);
    });
    retrieve.mockImplementationOnce(async () => says(who, RENEWED_END));
    const body = await (await subscriptionPage(request("/api/subscription"))).json();
    expect(body.subscription.currentPeriodEnd).toBe(RENEWED_END);
    expect((await now(who)).subscriptionEndsAt).toEqual(date(RENEWED_END));
  });

  it("the subscription page goes by the account when it changes both times", async () => {
    const who = await account();
    retrieve.mockImplementationOnce(async () => {
      await renew(who);
      return says(who, OLD_END);
    });
    retrieve.mockImplementationOnce(async () => {
      await prisma.user.update({ where: { id: who.id }, data: { subscriptionStatus: "CANCELED" }, select: { id: true } });
      return says(who, RENEWED_END);
    });
    const body = await (await subscriptionPage(request("/api/subscription"))).json();
    expect(body.subscription?.status ?? "none").not.toBe("active");
    expect((await now(who)).subscriptionStatus).toBe("CANCELED");
    expect(retrieve).toHaveBeenCalledTimes(2);
  });

  it("the check after paying keeps the renewal", async () => {
    const who = await account();
    list.mockImplementation(async () => {
      await renew(who);
      return { data: [says(who, OLD_END)] };
    });
    const res = await checkActive(new NextRequest("http://localhost/api/check-active-subscription", { method: "POST" }));
    expect(res.status).toBe(200);
    expect(await now(who)).toMatchObject({ subscriptionEndsAt: date(RENEWED_END), nextBillingDate: date(RENEWED_END) });
  });

  it("a late delivery from Stripe is tried again instead of moving the end back", async () => {
    const who = await account();
    retrieve.mockImplementation(async () => {
      await renew(who);
      return says(who, OLD_END + DAY);
    });
    const event = (end: number) =>
      ({
        id: `evt_${who.sub}`,
        type: "customer.subscription.updated",
        created: 1,
        data: { object: says(who, end) },
      }) as unknown as Stripe.Event;
    await handleSubscriptionUpdated(event(OLD_END + DAY)).catch(() => undefined);
    expect((await now(who)).subscriptionEndsAt).toEqual(date(RENEWED_END));
  });

  it("keeps the stored dates when Stripe leaves the period out", async () => {
    const who = await account();
    list.mockResolvedValue({ data: [says(who, null)] });
    await checkActive(new NextRequest("http://localhost/api/check-active-subscription", { method: "POST" }));
    session.mockResolvedValue(paid(who));
    retrieve.mockResolvedValue(says(who, null));
    expect((await verify(request("/api/verify-subscription", { sessionId: `cs_${who.sub}` }))).status).toBe(200);
    expect(await now(who)).toMatchObject({ subscriptionEndsAt: date(OLD_END), nextBillingDate: date(OLD_END) });
  });

  it("records only a plan as the plan", async () => {
    const who = await account({ subscriptionId: null, subscriptionStatus: "TRIAL", subscriptionEndsAt: null, nextBillingDate: null });
    const seat = says(who, RENEWED_END, { metadata: { userId: who.id, type: "technician_seats" } });
    list.mockResolvedValue({ data: [seat] });
    retrieve.mockResolvedValue(seat);
    session.mockResolvedValue(paid(who));
    const checked = await checkActive(new NextRequest("http://localhost/api/check-active-subscription", { method: "POST" }));
    expect(checked.status).toBe(404);
    await verify(request("/api/verify-subscription", { sessionId: `cs_${who.sub}` }));
    await subscriptionPage(request("/api/subscription"));
    expect(await now(who)).toMatchObject({ subscriptionId: null, subscriptionStatus: "TRIAL" });
  });

  it("a payment whose bonus could not be saved is a first delivery again", async () => {
    const who = await account({ subscriptionId: null, subscriptionStatus: "TRIAL", subscriptionEndsAt: null, nextBillingDate: null });
    retrieve.mockResolvedValue(says(who, RENEWED_END));
    const event = {
      id: `evt_paid_${who.sub}`,
      type: "checkout.session.completed",
      created: 1,
      data: { object: paid(who) },
    } as unknown as Stripe.Event;
    const constraint = `no_bonus_${S.replace(/\W/g, "_")}`;
    await prisma.$executeRawUnsafe(
      `ALTER TABLE "User" ADD CONSTRAINT ${constraint} CHECK (id <> '${who.id}' OR NOT "signupBonusApplied") NOT VALID`,
    );
    try {
      await expect(handleCheckoutCompleted(event)).rejects.toThrow();
    } finally {
      await prisma.$executeRawUnsafe(`ALTER TABLE "User" DROP CONSTRAINT ${constraint}`);
    }
    expect(await now(who)).toMatchObject({ subscriptionStatus: "TRIAL", signupBonusApplied: false });
    expect(receipt).not.toHaveBeenCalled();

    await handleCheckoutCompleted(event);
    await handleCheckoutCompleted(event);
    expect(await now(who)).toMatchObject({
      subscriptionStatus: "ACTIVE",
      signupBonusApplied: true,
      addonReports: PRICING_CONFIG.pricing.monthly.signupBonus,
    });
    expect(receipt).toHaveBeenCalledTimes(1);
  });
});
