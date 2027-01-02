/**
 * Stripe is asked, the account is written to while it answers, and then the
 * older answer comes back. Whoever asked, what was written stays, and nobody is
 * told otherwise. Against a real database;
 * Stripe and the emails are stand-ins. Runs when DATABASE_URL is set.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type Stripe from "stripe";

const { sessions, price, invoice, construct, event, failedEmail, endedEmail, signedIn, retrieve, list, session, receipt, customers, update, product } = vi.hoisted(() => ({
  sessions: vi.fn(),
  price: vi.fn(),
  invoice: vi.fn(),
  construct: vi.fn(),
  event: vi.fn(),
  failedEmail: vi.fn(),
  endedEmail: vi.fn(),
  update: vi.fn(),
  product: vi.fn(),
  customers: vi.fn(),
  signedIn: vi.fn(),
  retrieve: vi.fn(),
  list: vi.fn(),
  session: vi.fn(),
  receipt: vi.fn(),
}));
vi.mock("next/headers", () => ({ headers: async () => new Map([["stripe-signature", "sig"]]) }));
vi.mock("next-auth", () => ({ getServerSession: signedIn }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: vi.fn(async () => null) }));
vi.mock("@/lib/email", async (original) => ({
  ...(await original<typeof import("@/lib/email")>()),
  sendSubscriptionActivatedEmail: receipt,
  sendPaymentFailedEmail: failedEmail,
  sendSubscriptionCancelledEmail: endedEmail,
}));
vi.mock("@/lib/stripe", async (original) => ({
  ...(await original<typeof import("@/lib/stripe")>()),
  stripe: {
    subscriptions: { retrieve, list, update },
    products: { retrieve: product },
    checkout: { sessions: { retrieve: session, list: sessions } },
    customers: { list: customers },
    invoices: { retrieve: invoice },
    webhooks: { constructEvent: construct },
    events: { retrieve: event },
    prices: { retrieve: price },
  },
}));

import { POST as cancel } from "@/app/api/cancel-subscription/route";
import { POST as checkActive } from "@/app/api/check-active-subscription/route";
import { POST as reactivate } from "@/app/api/reactivate-subscription/route";
import { GET as subscriptionPage } from "@/app/api/subscription/route";
import { POST as verify } from "@/app/api/verify-subscription/route";
import {
  handleCheckoutCompleted,
  handleSubscriptionUpdated,
  POST as webhook,
} from "@/app/api/webhooks/stripe/route";
import { resendUnsentReceipts } from "@/lib/billing/subscription-receipt";
import { EmailDeliveryNotAttempted, EmailDeliveryRejected } from "@/lib/email-delivery-errors";
import { prisma } from "@/lib/prisma";
import { LIFETIME_PRICING_EMAIL } from "@/lib/lifetime-pricing";
import { PRICING_CONFIG } from "@/lib/pricing";

process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_secret";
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
        lastBillingDate: true,
        subscriptionPlan: true,
        lifetimeAccess: true,
        stripeCustomerId: true,
        monthlyReportsUsed: true,
        creditsRemaining: true,
        addonReports: true,
        signupBonusApplied: true,
      },
    });
  /** Anything written to the account, so that it is not as it was read. */
  const set = (who: Account, data: Record<string, unknown>) =>
    prisma.user.update({ where: { id: who.id }, data, select: { id: true } });
  const check = () => checkActive(new NextRequest("http://localhost/api/check-active-subscription", { method: "POST" }));
  const confirm = (who: Account) => verify(request("/api/verify-subscription", { sessionId: `cs_${who.sub}` }));
  const page = async (query = "") => (await subscriptionPage(request(`/api/subscription${query}`))).json();
  const listed = (...data: Stripe.Subscription[]) => ({ data, has_more: false });
  const updatedEvent = (who: Account) =>
    ({
      id: `evt_${who.sub}`,
      type: "customer.subscription.updated",
      created: 1,
      data: { object: says(who, OLD_END) },
    }) as unknown as Stripe.Event;
  const checkoutEvent = (who: Account) =>
    ({
      id: `evt_paid_${who.sub}`,
      type: "checkout.session.completed",
      created: 1,
      data: { object: paid(who) },
    }) as unknown as Stripe.Event;
  const NEW = { subscriptionId: null, subscriptionStatus: "TRIAL", subscriptionEndsAt: null, nextBillingDate: null };
  const seat = (who: Account, metadata: Record<string, string>) =>
    says(who, RENEWED_END, {
      metadata: { userId: who.id, ...metadata },
      items: { data: [{ price: { id: "price_seat", recurring: { interval: "month" } }, current_period_end: RENEWED_END }] },
    });
  const request = (path: string, body?: unknown) =>
    new NextRequest(`http://localhost${path}`, body ? { method: "POST", body: JSON.stringify(body) } : { method: body === undefined ? "GET" : "POST" });
  let deliveries = 0;
  /** As Stripe sends it. What it holds now is for `retrieve` to say. */
  const deliver = async (type: string, object: unknown) => {
    deliveries += 1;
    const sent = { id: `evt_${S}_${deliveries}`, type, created: 1, data: { object } };
    construct.mockReturnValue(sent);
    event.mockResolvedValue(sent);
    return (await webhook(request("/api/webhooks/stripe", {}))).status;
  };
  const invoiceOf = (who: Account, more: Record<string, unknown> = {}) => ({
    id: `in_${who.sub}`,
    customer: who.stripeCustomerId,
    status: "open",
    currency: "aud",
    amount_due: 9900,
    amount_remaining: 9900,
    parent: { subscription_details: { subscription: who.sub, metadata: { userId: who.id } } },
    ...more,
  });
  /** A seat that only its product says is one, and Stripe gives the product by id. */
  const bareSeat = (who: Account, more: Record<string, unknown> = {}) => {
    product.mockImplementation(async (id: string) => ({ id, metadata: id === "prod_seat" ? { sku: "TECHNICIAN_SEATS" } : {} }));
    return says(who, RENEWED_END, {
      metadata: {},
      items: {
        data: [{ price: { id: "price_seat", product: "prod_seat", recurring: { interval: "month" } }, current_period_end: RENEWED_END }],
      },
      ...more,
    });
  };
  const yearly = (who: Account, more: Record<string, unknown> = {}) => {
    const sub = says(who, RENEWED_END, more);
    sub.items.data[0].price = { id: "price_year", recurring: { interval: "year" } } as never;
    return sub;
  };
  /** Stripe answers for each subscription by its own id. */
  const holds = (...subs: Stripe.Subscription[]) => {
    const has = new Map(subs.map((sub) => [sub.id, sub]));
    retrieve.mockImplementation(async (id: string) => {
      const sub = has.get(id);
      if (!sub) throw Object.assign(new Error("No such subscription"), { code: "resource_missing" });
      return sub;
    });
  };
  const history = (who: Account) =>
    prisma.subscriptionEvent.findMany({ where: { userId: who.id }, select: { eventType: true }, take: 20 });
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
    receipt.mockResolvedValue({ data: { id: "email_1" }, error: null });
    customers.mockResolvedValue({ data: [] });
    sessions.mockResolvedValue({ data: [], has_more: false });
    for (const send of [failedEmail, endedEmail]) send.mockResolvedValue({ data: { id: "email_3" }, error: null });
    price.mockImplementation(async (id: string) => ({
      nickname: null,
      unit_amount: id === PRICING_CONFIG.prices.monthly ? 9900 : 1100,
      currency: "aud",
      recurring: { interval: "month" },
    }));
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterAll(async () => {
    await prisma.outboundEmailDelivery.deleteMany({ where: { recipient: { startsWith: S } } });
    await prisma.notification.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.stripeWebhookEvent.deleteMany({ where: { stripeEventId: { startsWith: `evt_${S}` } } });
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
    expect(retrieve).toHaveBeenCalledTimes(2);
    expect(body.subscription.currentPeriodEnd).toBe(RENEWED_END);
    expect((await now(who)).subscriptionEndsAt).toEqual(date(RENEWED_END));
  });

  it("the subscription page goes by the account when it never holds still", async () => {
    const who = await account();
    retrieve.mockImplementation(async () => {
      await set(who, { subscriptionStatus: "CANCELED", totalCreditsUsed: { increment: 1 } });
      return says(who, RENEWED_END);
    });
    const res = await subscriptionPage(request("/api/subscription?refresh=true"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ subscription: { status: "canceled" }, refreshed: false });
    expect((await now(who)).subscriptionStatus).toBe("CANCELED");
  });

  it("the subscription page shows what was written while Stripe failed to answer", async () => {
    const who = await account();
    retrieve.mockImplementation(async () => {
      await renew(who);
      throw new Error("stripe is down");
    });
    expect((await page()).subscription.currentPeriodEnd).toBe(RENEWED_END);
    expect(await page("?refresh=true")).toMatchObject({ refreshed: false });
  });

  // Both ways a browser confirms a purchase, each asked what the other is.
  const ways = [
    {
      name: "the check after paying",
      answer: (by: () => Promise<Stripe.Subscription>) => list.mockImplementation(async () => listed(await by())),
      ask: (_who: Account) => check(),
      asked: list,
    },
    {
      name: "the return from checkout",
      answer: (by: () => Promise<Stripe.Subscription>) => retrieve.mockImplementation(by),
      ask: confirm,
      asked: retrieve,
    },
  ];

  it.each(ways)("$name keeps the renewal", async ({ answer, ask, asked }) => {
    const who = await account();
    session.mockResolvedValue(paid(who));
    let first = true;
    answer(async () => {
      if (!first) return says(who, RENEWED_END);
      first = false;
      await renew(who);
      return says(who, OLD_END);
    });
    expect((await ask(who)).status).toBe(200);
    expect(asked).toHaveBeenCalledTimes(2);
    expect(await now(who)).toMatchObject({ subscriptionEndsAt: date(RENEWED_END), nextBillingDate: date(RENEWED_END) });
  });

  it.each(ways)("$name never reports a plan that was cancelled meanwhile as started", async ({ answer, ask }) => {
    const who = await account();
    session.mockResolvedValue(paid(who));
    let first = true;
    answer(async () => {
      if (!first) return says(who, OLD_END, { status: "canceled" });
      first = false;
      await set(who, { subscriptionStatus: "CANCELED" });
      return says(who, OLD_END);
    });
    const res = await ask(who);
    expect(res.ok).toBe(false);
    expect((await res.json()).success).toBeUndefined();
    expect((await now(who)).subscriptionStatus).toBe("CANCELED");
  });

  it.each(ways)("$name says to try again when the account never holds still", async ({ answer, ask }) => {
    const who = await account();
    session.mockResolvedValue(paid(who));
    answer(async () => {
      await set(who, { totalCreditsUsed: { increment: 1 } });
      return says(who, RENEWED_END);
    });
    expect((await ask(who)).status).toBe(409);
    expect((await now(who)).subscriptionEndsAt).toEqual(date(OLD_END));
  });

  it.each(ways)("$name never trades lifetime access bought meanwhile for a monthly plan", async ({ answer, ask }) => {
    const who = await account();
    session.mockResolvedValue(paid(who));
    answer(async () => {
      await set(who, { lifetimeAccess: true, subscriptionPlan: "Lifetime" });
      return says(who, RENEWED_END);
    });
    expect((await (await ask(who)).json()).subscription).toMatchObject({ plan: "Lifetime" });
    expect(await now(who)).toMatchObject({ lifetimeAccess: true, subscriptionPlan: "Lifetime" });
  });

  it.each(ways)("$name clears an ended plan's dates when the new one comes without any", async ({ answer, ask }) => {
    const who = await account({ subscriptionId: `sub_old_${S}_${count}`, subscriptionStatus: "CANCELED", lastBillingDate: date(OLD_END - DAY) });
    session.mockResolvedValue(paid(who));
    answer(async () => says(who, null, { created: 2 }));
    if (ask === confirm) {
      retrieve.mockImplementation(async (id: string) =>
        id === who.sub ? says(who, null, { created: 2 }) : says({ ...who, sub: id }, OLD_END, { status: "canceled" }),
      );
    }
    expect((await ask(who)).status).toBe(200);
    expect(await now(who)).toMatchObject({
      subscriptionId: who.sub,
      subscriptionEndsAt: null,
      nextBillingDate: null,
      lastBillingDate: null,
    });
  });

  it("the check after paying finds a plan begun while Stripe's list was still empty", async () => {
    const who = await account(NEW);
    list.mockImplementationOnce(async () => {
      await set(who, { subscriptionId: who.sub, subscriptionStatus: "ACTIVE" });
      return listed();
    });
    list.mockImplementation(async () => listed(says(who, RENEWED_END)));
    expect((await check()).status).toBe(200);
  });

  it("the check after paying reads past Stripe's first page", async () => {
    const who = await account(NEW);
    list.mockImplementation(async ({ starting_after }: { starting_after?: string }) =>
      starting_after ? listed(says(who, RENEWED_END)) : { data: [seat({ ...who, sub: "sub_seat" }, { type: "technician_seats_addon" })], has_more: true },
    );
    expect((await check()).status).toBe(200);
    expect((await now(who)).subscriptionId).toBe(who.sub);
  });

  it("of two plans made in the same second the one held stays, with the month's usage", async () => {
    const who = await account({ monthlyReportsUsed: 7 });
    list.mockResolvedValue(listed(says({ ...who, sub: "sub_twin" }, RENEWED_END), says(who, RENEWED_END)));
    expect((await check()).status).toBe(200);
    expect(await now(who)).toMatchObject({ subscriptionId: who.sub, monthlyReportsUsed: 7 });
  });

  it("a customer a checkout saved meanwhile is not replaced by one found by email", async () => {
    const who = await account({ ...NEW, stripeCustomerId: null });
    const real = `cus_real_${S}`;
    customers.mockImplementationOnce(async () => {
      await set(who, { stripeCustomerId: real });
      return { data: [{ id: "cus_by_email", metadata: {} }] };
    });
    list.mockResolvedValue(listed());
    expect((await check()).status).toBe(404);
    expect((await now(who)).stripeCustomerId).toBe(real);
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ customer: real }));
  });

  it("a delivery whose account never holds still is sent again instead of moving the end back", async () => {
    const who = await account();
    retrieve.mockImplementation(async () => {
      await renew(who);
      return says(who, OLD_END + DAY);
    });
    await expect(handleSubscriptionUpdated(updatedEvent(who))).rejects.toThrow("changed while Stripe was being read");
    expect((await now(who)).subscriptionEndsAt).toEqual(date(RENEWED_END));
  });

  it.each([
    ["with the same new end", RENEWED_END],
    ["with no dates at all", null],
  ])("a failed payment read before it recovered is not written over the recovery: %s", async (_what, end) => {
    const who = await account();
    retrieve.mockImplementationOnce(async () => {
      await set(who, { subscriptionStatus: "PAST_DUE" });
      await set(who, { subscriptionStatus: "ACTIVE", subscriptionEndsAt: date(RENEWED_END), nextBillingDate: date(RENEWED_END) });
      return says(who, end, { status: "past_due" });
    });
    retrieve.mockImplementation(async () => says(who, RENEWED_END));
    await handleSubscriptionUpdated(updatedEvent(who));
    expect(await now(who)).toMatchObject({ subscriptionStatus: "ACTIVE", subscriptionEndsAt: date(RENEWED_END) });
  });

  it("a payment that fails and recovers in one period doesn't pass for no change", async () => {
    const who = await account();
    retrieve.mockImplementationOnce(async () => {
      await set(who, { subscriptionStatus: "PAST_DUE" });
      await set(who, { subscriptionStatus: "ACTIVE" });
      return says(who, OLD_END, { status: "past_due" });
    });
    retrieve.mockImplementation(async () => says(who, OLD_END));
    await page();
    expect((await now(who)).subscriptionStatus).toBe("ACTIVE");
  });

  it("keeps the stored dates when Stripe leaves the period out", async () => {
    const who = await account();
    list.mockResolvedValue(listed(says(who, null)));
    await check();
    session.mockResolvedValue(paid(who));
    retrieve.mockResolvedValue(says(who, null));
    expect((await confirm(who)).status).toBe(200);
    expect(await now(who)).toMatchObject({ subscriptionEndsAt: date(OLD_END), nextBillingDate: date(OLD_END) });
    expect((await page()).subscription.currentPeriodEnd).toBe(OLD_END);
  });

  it.each([
    ["says what it is", { type: "technician_seats_addon", sku: "TECHNICIAN_SEATS" }],
    ["says only which add-on", { sku: "TECHNICIAN_SEATS" }],
  ])("a seat that %s is never the plan", async (_what, metadata) => {
    const who = await account(NEW);
    const bought = seat(who, metadata);
    list.mockResolvedValue(listed(bought));
    retrieve.mockResolvedValue(bought);
    session.mockResolvedValue(paid(who));
    expect((await check()).status).toBe(404);
    expect((await confirm(who)).status).toBe(400);
    await handleCheckoutCompleted(checkoutEvent(who));
    expect(await now(who)).toMatchObject({
      subscriptionId: null,
      subscriptionStatus: "TRIAL",
      addonReports: 0,
      signupBonusApplied: false,
    });
    expect(receipt).not.toHaveBeenCalled();
  });

  it.each([
    ["a seat", (who: Account) => seat(who, { type: "technician_seats_addon" })],
    ["another user's", (who: Account) => says(who, RENEWED_END, { metadata: { userId: "somebody_else" } })],
    ["another customer's", (who: Account) => says(who, RENEWED_END, { metadata: {}, customer: "cus_somebody_else" })],
  ])("the subscription page shows no plan when what is on file is %s", async (_what, stored) => {
    const who = await account();
    retrieve.mockResolvedValue(stored(who));
    expect((await page()).subscription).toBeNull();
    expect((await now(who)).subscriptionEndsAt).toEqual(date(OLD_END));
  });

  it("a purchase matched by email alone never brings in another customer's subscription", async () => {
    const who = await account(NEW);
    session.mockResolvedValue({ ...paid(who), metadata: {}, customer_email: who.email, customer: "cus_somebody_else" });
    retrieve.mockResolvedValue(says(who, RENEWED_END, { metadata: {}, customer: "cus_somebody_else" }));
    expect((await confirm(who)).status).toBe(403);
    // Nor one whose subscription is billed to someone other than who paid.
    session.mockResolvedValue(paid(who));
    expect((await confirm(who)).status).toBe(403);
    expect((await now(who)).subscriptionId).toBeNull();
  });

  it("a lifetime payment that names nobody is not reported as done", async () => {
    const who = await account(NEW);
    session.mockResolvedValue({ ...paid(who), mode: "payment", customer_email: who.email, metadata: { type: "lifetime" } });
    expect((await confirm(who)).status).toBe(400);
    expect((await now(who)).lifetimeAccess).toBe(false);
  });

  it("an account that is gone, a purchase Stripe doesn't know and a request that says nothing are each told so", async () => {
    const who = await account(NEW);
    session.mockResolvedValue({ ...paid(who), metadata: { userId: "gone" } });
    retrieve.mockResolvedValue(says(who, RENEWED_END));
    signedIn.mockResolvedValue({ user: { id: "gone", email: who.email } });
    expect((await confirm(who)).status).toBe(404);
    session.mockRejectedValue(Object.assign(new Error("No such session"), { code: "resource_missing" }));
    expect((await confirm(who)).status).toBe(404);
    for (const body of ["null", '{"sessionId":7}', '{"sessionId":{"id":"cs_1"}}']) {
      const res = await verify(new NextRequest("http://localhost/api/verify-subscription", { method: "POST", body }));
      expect(res.status).toBe(400);
    }
  });

  it("a plan that isn't running leaves the credits to the reports that count them down", async () => {
    const who = await account({ creditsRemaining: 5 });
    retrieve.mockResolvedValue(says(who, OLD_END, { status: "unpaid" }));
    await page();
    expect(await now(who)).toMatchObject({ subscriptionStatus: "EXPIRED", creditsRemaining: 5 });
  });

  it("reads the dates and the price from the plan, wherever it stands on the subscription", async () => {
    const who = await account();
    const both = says(who, RENEWED_END);
    both.items.data.unshift({
      price: { id: "price_seat", product: { metadata: { sku: "TECHNICIAN_SEATS" } } },
      current_period_end: OLD_END - DAY,
      current_period_start: OLD_END - 9 * DAY,
    } as never);
    retrieve.mockResolvedValue(both);
    expect((await page()).subscription).toMatchObject({ currentPeriodEnd: RENEWED_END, plan: { amount: 9900 } });
    expect((await now(who)).subscriptionEndsAt).toEqual(date(RENEWED_END));
  });

  describe("the receipt", () => {
    const owed = (who: Account) =>
      prisma.outboundEmailDelivery.findUnique({
        where: { idempotencyKey: `subscription-receipt:cs_${who.sub}` },
        select: { status: true, resolvedAt: true },
      });
    const waited = (who: Account) =>
      prisma.outboundEmailDelivery.update({
        where: { idempotencyKey: `subscription-receipt:cs_${who.sub}` },
        data: { updatedAt: new Date(Date.now() - 2 * 3600_000) },
      });

    it("that was never sent goes out later, once", async () => {
      const who = await account(NEW);
      session.mockResolvedValue(paid(who));
      retrieve.mockResolvedValue(says(who, RENEWED_END));
      receipt.mockRejectedValueOnce(new EmailDeliveryNotAttempted("not configured"));
      await handleCheckoutCompleted(checkoutEvent(who));
      expect((await now(who)).subscriptionStatus).toBe("ACTIVE");
      expect(await owed(who)).toMatchObject({ status: "FAILED", resolvedAt: null });

      await waited(who);
      await resendUnsentReceipts();
      await resendUnsentReceipts();
      await handleCheckoutCompleted(checkoutEvent(who));
      expect(await owed(who)).toMatchObject({ status: "SENT" });
      expect(receipt).toHaveBeenCalledTimes(2);
    });

    it("that was refused counts as tried, and two runs at once send it once", async () => {
      const who = await account(NEW);
      session.mockResolvedValue(paid(who));
      retrieve.mockResolvedValue(says(who, RENEWED_END));
      receipt.mockRejectedValue(new EmailDeliveryRejected("refused"));
      await handleCheckoutCompleted(checkoutEvent(who));
      await waited(who);
      expect(await resendUnsentReceipts()).toBe(1);

      receipt.mockReset();
      receipt.mockResolvedValue({ data: { id: "email_2" }, error: null });
      await prisma.outboundEmailDelivery.update({
        where: { idempotencyKey: `subscription-receipt:cs_${who.sub}` },
        data: { updatedAt: new Date(Date.now() - 6 * 3600_000) },
      });
      const sent = await Promise.all([resendUnsentReceipts(), resendUnsentReceipts()]);
      expect(sent.sort()).toEqual([0, 1]);
      expect(receipt).toHaveBeenCalledTimes(1);
    });

    it("a person has settled is not sent after all", async () => {
      const who = await account(NEW);
      session.mockResolvedValue(paid(who));
      retrieve.mockResolvedValue(says(who, RENEWED_END));
      receipt.mockRejectedValueOnce(new EmailDeliveryNotAttempted("not configured"));
      await handleCheckoutCompleted(checkoutEvent(who));
      await waited(who);
      session.mockImplementation(async () => {
        await prisma.outboundEmailDelivery.update({
          where: { idempotencyKey: `subscription-receipt:cs_${who.sub}` },
          data: { resolvedAt: new Date(), resolvedBy: "a person" },
        });
        return paid(who);
      });
      await resendUnsentReceipts();
      expect(receipt).toHaveBeenCalledTimes(1);
      expect(await owed(who)).toMatchObject({ status: "FAILED", resolvedAt: expect.any(Date) });
    });

    it("that another run sent meanwhile is not counted as tried", async () => {
      const who = await account(NEW);
      retrieve.mockResolvedValue(says(who, RENEWED_END));
      receipt.mockRejectedValueOnce(new EmailDeliveryNotAttempted("not configured"));
      await handleCheckoutCompleted(checkoutEvent(who));
      await waited(who);
      session.mockImplementation(async () => {
        await prisma.outboundEmailDelivery.update({
          where: { idempotencyKey: `subscription-receipt:cs_${who.sub}` },
          data: { status: "SENT", providerMessageId: "email_other" },
        });
        return paid(who);
      });
      expect(await resendUnsentReceipts()).toBe(0);
      expect(receipt).toHaveBeenCalledTimes(1);
    });

    it("is not sent late for what only its product says is a seat", async () => {
      const who = await account(NEW);
      session.mockResolvedValue(paid(who));
      retrieve.mockResolvedValue(says(who, RENEWED_END));
      receipt.mockRejectedValueOnce(new EmailDeliveryNotAttempted("not configured"));
      await handleCheckoutCompleted(checkoutEvent(who));
      retrieve.mockResolvedValue(bareSeat(who));
      await waited(who);
      await resendUnsentReceipts();
      expect(receipt).toHaveBeenCalledTimes(1);
    });

    it("is not sent late for a plan that has stopped", async () => {
      const who = await account(NEW);
      session.mockResolvedValue(paid(who));
      retrieve.mockResolvedValue(says(who, RENEWED_END));
      receipt.mockRejectedValueOnce(new EmailDeliveryNotAttempted("not configured"));
      await handleCheckoutCompleted(checkoutEvent(who));
      retrieve.mockResolvedValue(says(who, RENEWED_END, { status: "canceled" }));
      await waited(who);
      await resendUnsentReceipts();
      expect(receipt).toHaveBeenCalledTimes(1);
      expect((await owed(who))?.resolvedAt).toBeInstanceOf(Date);
    });

    it.each([
      ["yen has no cents", { amount_total: 9900, currency: "jpy" }, { amount: 9900, currency: "JPY" }],
      ["dinar has three decimals", { amount_total: 9900, currency: "kwd" }, { amount: 9.9, currency: "KWD" }],
      ["a total Stripe leaves out is not nothing", { amount_total: null }, null],
    ])("%s", async (_what, total, charged) => {
      const who = await account(NEW);
      retrieve.mockResolvedValue(says(who, null));
      const event = checkoutEvent(who);
      Object.assign(event.data.object, total);
      await handleCheckoutCompleted(event);
      // Nor is the next bill dated by when Stripe's message came.
      expect(receipt).toHaveBeenCalledWith(expect.objectContaining({ charged, nextBillingDate: null }));
    });
  });

  it("a delivery that changed nothing still tells an older one that it is the older one", async () => {
    const who = await account();
    retrieve.mockImplementationOnce(async () => {
      await handleSubscriptionUpdated(updatedEvent(who));
      return says(who, OLD_END, { status: "past_due" });
    });
    retrieve.mockImplementation(async () => says(who, OLD_END));
    await handleSubscriptionUpdated(updatedEvent(who));
    expect((await now(who)).subscriptionStatus).toBe("ACTIVE");
    expect(retrieve).toHaveBeenCalledTimes(3);
  });

  it("a delivery with the same end puts the other dates right", async () => {
    const who = await account({ nextBillingDate: null });
    retrieve.mockResolvedValue(says(who, OLD_END));
    await handleSubscriptionUpdated(updatedEvent(who));
    expect(await now(who)).toMatchObject({
      nextBillingDate: date(OLD_END),
      lastBillingDate: date(OLD_END - 30 * DAY),
    });
  });

  it("a plan that is over ended the day it did, and isn't billed again", async () => {
    const who = await account();
    retrieve.mockResolvedValue(says(who, RENEWED_END, { status: "canceled", ended_at: OLD_END - DAY }));
    await page();
    expect(await now(who)).toMatchObject({
      subscriptionStatus: "CANCELED",
      subscriptionEndsAt: date(OLD_END - DAY),
      nextBillingDate: null,
    });
  });

  it("the check after paying finds a plan saved while Stripe knew no customer", async () => {
    const who = await account({ ...NEW, stripeCustomerId: null });
    customers.mockImplementationOnce(async () => {
      await set(who, { stripeCustomerId: `cus_${who.sub}`, subscriptionId: who.sub, subscriptionStatus: "ACTIVE" });
      return { data: [] };
    });
    list.mockImplementation(async () => listed(says({ ...who, stripeCustomerId: `cus_${who.sub}` }, RENEWED_END)));
    expect((await check()).status).toBe(200);
  });

  it("the return from checkout asks again before it says the plan isn't running", async () => {
    const who = await account();
    session.mockResolvedValue(paid(who));
    retrieve.mockImplementationOnce(async () => {
      await renew(who);
      return says(who, OLD_END, { status: "past_due" });
    });
    retrieve.mockImplementation(async () => says(who, RENEWED_END));
    expect((await confirm(who)).status).toBe(200);
  });

  it("a lifetime payment confirmed for an account that is gone is told so", async () => {
    const who = await account(NEW);
    session.mockResolvedValue({ ...paid(who), mode: "payment", metadata: { type: "lifetime", userId: "gone" } });
    signedIn.mockResolvedValue({ user: { id: "gone", email: who.email } });
    expect((await confirm(who)).status).toBe(404);
  });

  describe("lifetime access", () => {
    const LIFETIME = { lifetimeAccess: true, subscriptionPlan: "Lifetime" };

    it("is not traded for a plan paid by the month, and nobody is sent its receipt", async () => {
      const who = await account({ ...LIFETIME, subscriptionId: null });
      retrieve.mockResolvedValue(says(who, RENEWED_END));
      await handleCheckoutCompleted(checkoutEvent(who));
      expect(await now(who)).toMatchObject({ ...LIFETIME, subscriptionId: null });
      expect(receipt).not.toHaveBeenCalled();
    });

    it("is not ended by an old plan that is still on file", async () => {
      const who = await account(LIFETIME);
      retrieve.mockResolvedValue(says(who, OLD_END, { status: "canceled", ended_at: OLD_END }));
      list.mockResolvedValue(listed());
      expect((await page("?refresh=true")).subscription).toMatchObject({ status: "active", plan: { name: "Lifetime" } });
      await handleSubscriptionUpdated(updatedEvent(who));
      expect(await now(who)).toMatchObject({ ...LIFETIME, subscriptionStatus: "ACTIVE" });
      // Nor does the page say it has, when that plan's end was written on the account.
      await set(who, { subscriptionStatus: "CANCELED" });
      expect((await page()).subscription).toMatchObject({
        status: "active",
        currentPeriodEnd: null,
        plan: { name: "Lifetime" },
      });
    });
  });

  it.each([
    ["has only the customer", {}],
    ["has neither", { stripeCustomerId: null }],
  ])("a refresh finds the plan of an account that %s on file", async (_what, without) => {
    const who = { ...(await account({ ...NEW, ...without })), stripeCustomerId: `cus_found_${S}_${count}` };
    if (!("stripeCustomerId" in without)) await set(who, { stripeCustomerId: who.stripeCustomerId });
    customers.mockResolvedValue({ data: [{ id: who.stripeCustomerId, metadata: {} }] });
    list.mockResolvedValue(listed(says(who, RENEWED_END)));
    retrieve.mockResolvedValue(says(who, RENEWED_END));
    expect(await page("?refresh=true")).toMatchObject({ refreshed: true, subscription: { id: who.sub, status: "active" } });
    expect(await now(who)).toMatchObject({ subscriptionId: who.sub, stripeCustomerId: who.stripeCustomerId });
  });

  it("a refresh says so when it could not look for the plan", async () => {
    await account(NEW);
    list.mockRejectedValue(new Error("stripe is down"));
    expect(await page("?refresh=true")).toMatchObject({ refreshed: false });
  });

  it("the subscription page shows a plan put on file while it was reading a seat", async () => {
    const who = await account();
    const real = { ...who, sub: `${who.sub}_real` };
    retrieve.mockImplementationOnce(async () => {
      await set(who, { subscriptionId: real.sub });
      return seat(who, { sku: "TECHNICIAN_SEATS" });
    });
    retrieve.mockImplementation(async () => says(real, RENEWED_END));
    expect((await page()).subscription).toMatchObject({ id: real.sub, currentPeriodEnd: RENEWED_END });
  });

  it("the subscription page guesses no price while Stripe can't be reached", async () => {
    await account();
    retrieve.mockRejectedValue(new Error("stripe is down"));
    expect((await page()).subscription.plan).toMatchObject({ name: PRICING_CONFIG.pricing.monthly.name, amount: null });
  });

  it("the subscription page shows no start that is later than the end it stands beside", async () => {
    const who = await account({ lastBillingDate: date(RENEWED_END) });
    const noStart = says(who, OLD_END);
    delete (noStart.items.data[0] as { current_period_start?: number }).current_period_start;
    retrieve.mockResolvedValue(noStart);
    expect((await page()).subscription).toMatchObject({ currentPeriodStart: null, currentPeriodEnd: OLD_END });
  });

  it("a product Stripe gives only by id is read before its subscription counts as the plan", async () => {
    const who = await account(NEW);
    const byId = says(who, RENEWED_END);
    byId.items.data[0].price = { id: "price_any", product: "prod_any", recurring: { interval: "month" } } as never;
    list.mockResolvedValue(listed(byId));
    product.mockResolvedValue({ id: "prod_any", metadata: { sku: "TECHNICIAN_SEATS" } });
    expect((await check()).status).toBe(404);
    product.mockResolvedValue({ id: "prod_any", metadata: {} });
    expect((await check()).status).toBe(200);
  });

  describe("a paid checkout", () => {
    it("starts the month's reports again on a new plan", async () => {
      const who = await account({ subscriptionId: `sub_was_${S}_${count}`, subscriptionStatus: "CANCELED", monthlyReportsUsed: 7 });
      retrieve.mockImplementation(async (id: string) =>
        id === who.sub ? says(who, RENEWED_END) : says({ ...who, sub: id }, OLD_END, { status: "canceled" }),
      );
      await handleCheckoutCompleted(checkoutEvent(who));
      expect(await now(who)).toMatchObject({ subscriptionId: who.sub, monthlyReportsUsed: 0 });
    });

    it("counts when Stripe gives its customer and subscription whole", async () => {
      const who = await account({ ...NEW, stripeCustomerId: null });
      const customer = `cus_whole_${S}`;
      const event = checkoutEvent(who);
      Object.assign(event.data.object, { customer: { id: customer }, subscription: { id: who.sub } });
      retrieve.mockResolvedValue(says({ ...who, stripeCustomerId: customer }, RENEWED_END));
      await handleCheckoutCompleted(event);
      expect(await now(who)).toMatchObject({ subscriptionId: who.sub, stripeCustomerId: customer, subscriptionStatus: "ACTIVE" });
    });

    it("with nothing on its subscription gives no plan", async () => {
      const who = await account(NEW);
      retrieve.mockResolvedValue(says(who, null, { items: { data: [] } }));
      await handleCheckoutCompleted(checkoutEvent(who));
      expect(await now(who)).toMatchObject({ subscriptionStatus: "TRIAL", subscriptionId: null, addonReports: 0 });
      expect(receipt).not.toHaveBeenCalled();
    });

    it("of a plan told to stop names no next bill on its receipt", async () => {
      const who = await account(NEW);
      retrieve.mockResolvedValue(says(who, RENEWED_END, { cancel_at_period_end: true }));
      await handleCheckoutCompleted(checkoutEvent(who));
      expect(receipt).toHaveBeenCalledWith(expect.objectContaining({ nextBillingDate: null }));
    });
  });

  it("an add-on known only by its SKU never brings an ended plan back", async () => {
    const who = await account({ subscriptionStatus: "EXPIRED" });
    retrieve.mockResolvedValue(seat(who, { sku: "TECHNICIAN_SEATS" }));
    await handleSubscriptionUpdated(updatedEvent(who));
    expect((await now(who)).subscriptionStatus).toBe("EXPIRED");
  });

  describe("stopping a plan and taking it up again", () => {
    const stop = () => cancel(request("/api/cancel-subscription", {}));
    const resume = () => reactivate(request("/api/reactivate-subscription", {}));
    beforeEach(() => update.mockImplementation(async (id: string) => ({ id })));

    it.each([
      ["stopping", stop],
      ["taking up", resume],
    ])("%s leaves alone the customer another account has on file", async (_what, act) => {
      const other = await account();
      const who = await account({ ...NEW, stripeCustomerId: null });
      customers.mockResolvedValue({ data: [{ id: other.stripeCustomerId, metadata: {} }] });
      list.mockResolvedValue(listed(says(other, RENEWED_END, { metadata: {} })));
      expect((await act()).ok).toBe(false);
      expect(update).not.toHaveBeenCalled();
      expect((await now(who)).stripeCustomerId).toBeNull();
    });

    it.each([
      ["stopping", stop],
      ["taking up", resume],
    ])("%s goes by the plan that runs, not the ended one on file", async (_what, act) => {
      const who = await account();
      const running = says({ ...who, sub: `${who.sub}_new` }, RENEWED_END, { created: 2 });
      const ended = says(who, OLD_END, { status: "canceled", ended_at: OLD_END });
      retrieve.mockResolvedValue(ended);
      list.mockResolvedValue(listed(running, ended));
      update.mockResolvedValue(running);
      expect((await act()).status).toBe(200);
      expect(update.mock.calls.map(([id]) => id)).toEqual([`${who.sub}_new`]);
    });

    it("a plan behind on a payment stays behind when it is taken up again", async () => {
      const who = await account({ subscriptionStatus: "PAST_DUE" });
      const late = says(who, OLD_END, { status: "past_due" });
      retrieve.mockResolvedValue(late);
      update.mockResolvedValue(late);
      expect((await resume()).status).toBe(200);
      expect((await now(who)).subscriptionStatus).toBe("PAST_DUE");
    });

    it("what was written while Stripe took the plan up again stays", async () => {
      const who = await account();
      retrieve.mockResolvedValue(says(who, OLD_END));
      update.mockImplementation(async () => {
        await set(who, { subscriptionStatus: "PAST_DUE" });
        return says(who, OLD_END);
      });
      expect((await resume()).status).toBe(200);
      expect((await now(who)).subscriptionStatus).toBe("PAST_DUE");
    });
  });

  describe("the customer with the account's email", () => {
    const alone = { ...NEW, stripeCustomerId: null };
    const found = (who: Account, name: string) => ({ ...who, stripeCustomerId: `cus_${name}_${who.sub}` });
    const listedFor = (...subs: Stripe.Subscription[]) =>
      list.mockImplementation(async ({ customer }: { customer: string }) =>
        listed(...subs.filter((sub) => sub.customer === customer)),
      );

    it("is the one with the plan, wherever it stands in Stripe's list", async () => {
      const who = await account(alone);
      const real = found(who, "real");
      const empty = found(who, "empty");
      customers.mockImplementation(async ({ starting_after }: { starting_after?: string }) =>
        starting_after
          ? { data: [{ id: real.stripeCustomerId, metadata: { userId: who.id } }], has_more: false }
          : { data: [{ id: empty.stripeCustomerId, metadata: {} }], has_more: true },
      );
      listedFor(says(real, RENEWED_END));
      expect((await check()).status).toBe(200);
      expect(await now(who)).toMatchObject({ subscriptionId: who.sub, stripeCustomerId: real.stripeCustomerId });
    });

    it("is not put on file when its plan belongs to another account, or it has no plan and names nobody", async () => {
      const who = await account(alone);
      const only = found(who, "only");
      customers.mockResolvedValue({ data: [{ id: only.stripeCustomerId, metadata: {} }] });
      listedFor(says(only, RENEWED_END, { metadata: { userId: "another" } }));
      expect((await check()).status).toBe(404);
      listedFor();
      expect((await check()).status).toBe(404);
      expect((await now(who)).stripeCustomerId).toBeNull();
    });

    it("that has the plan is used to stop it and to take it up again, and is then kept", async () => {
      const who = await account(alone);
      const real = found(who, "real");
      const empty = found(who, "empty");
      customers.mockResolvedValue({
        data: [
          { id: empty.stripeCustomerId, metadata: {} },
          { id: real.stripeCustomerId, metadata: {} },
        ],
      });
      listedFor(says(real, RENEWED_END));
      update.mockResolvedValue(says(real, RENEWED_END));
      expect((await cancel(request("/api/cancel-subscription", {}))).status).toBe(200);
      expect((await reactivate(request("/api/reactivate-subscription", {}))).status).toBe(200);
      expect(update.mock.calls.map(([id]) => id)).toEqual([who.sub, who.sub]);
      expect((await now(who)).stripeCustomerId).toBe(real.stripeCustomerId);
    });
  });

  describe("a seat that only its product says is one", () => {
    it.each([
      ["a plan begun", (_who: Account, plan: Stripe.Subscription) => deliver("customer.subscription.created", plan)],
      ["a paid checkout", async (who: Account) => handleCheckoutCompleted(checkoutEvent(who))],
      ["the return from checkout", (who: Account) => confirm(who)],
    ])("on file never keeps the plan off: %s", async (_what, begin) => {
      const who = await account({ subscriptionStatus: "TRIAL" });
      const real = { ...who, sub: `${who.sub}_real` };
      await set(who, { subscriptionId: `${who.sub}_seat` });
      const plan = says(real, RENEWED_END, { created: 1 });
      holds(bareSeat({ ...who, sub: `${who.sub}_seat` }, { created: 9 }), plan);
      session.mockResolvedValue(paid(real));
      await begin(real, plan);
      expect(await now(who)).toMatchObject({ subscriptionId: real.sub, subscriptionStatus: "ACTIVE" });
    });

    it("that isn't paid says nothing about the plan", async () => {
      const who = await account();
      holds(bareSeat(who, { status: "past_due" }));
      invoice.mockResolvedValue(invoiceOf(who));
      expect(await deliver("invoice.payment_failed", invoiceOf(who))).toBe(200);
      expect(failedEmail).not.toHaveBeenCalled();
      expect((await now(who)).subscriptionStatus).toBe("ACTIVE");
    });
  });

  describe.each([
    ["with its flag", { lifetimeAccess: true, subscriptionPlan: "Lifetime" }],
    ["from before there was a flag", { lifetimeAccess: false, subscriptionPlan: "Lifetime" }],
  ])("lifetime access %s", (_what, LIFETIME) => {
    it("outlives the plan held before it, and nobody is told it ended", async () => {
      const who = await account(LIFETIME);
      const ended = says(who, OLD_END, { status: "canceled", ended_at: OLD_END });
      holds(ended);
      expect(await deliver("customer.subscription.deleted", ended)).toBe(200);
      holds(says(who, OLD_END, { status: "unpaid" }));
      await handleSubscriptionUpdated(updatedEvent(who));
      expect(await now(who)).toMatchObject({ ...LIFETIME, subscriptionStatus: "ACTIVE", subscriptionEndsAt: date(OLD_END) });
      expect(endedEmail).not.toHaveBeenCalled();
    });

    it("stays when a monthly plan is confirmed", async () => {
      const who = await account(LIFETIME);
      session.mockResolvedValue(paid(who));
      holds(yearly(who));
      expect((await (await confirm(who)).json()).subscription).toMatchObject({ plan: "Lifetime" });
      expect(await now(who)).toMatchObject(LIFETIME);
    });

    it("says when the plan held before it is still charged, and when it can't tell", async () => {
      const who = await account(LIFETIME);
      holds(says(who, RENEWED_END));
      expect((await page()).subscription).toMatchObject({ plan: { name: "Lifetime" }, alsoCharged: { id: who.sub } });
      holds(says(who, RENEWED_END, { cancel_at_period_end: true }));
      list.mockResolvedValue(listed());
      expect((await page()).subscription.alsoCharged).toEqual({ id: null });
      retrieve.mockRejectedValue(new Error("stripe is down"));
      expect((await page()).subscription.alsoCharged).toBeNull();
    });
  });

  it("a lifetime payment is found before a monthly plan, past the first page, whatever case the email is in", async () => {
    await prisma.user.deleteMany({ where: { email: LIFETIME_PRICING_EMAIL.toUpperCase() } });
    const who = await account({ ...NEW, email: LIFETIME_PRICING_EMAIL.toUpperCase(), stripeCustomerId: `cus_life_${S}` });
    list.mockResolvedValue(listed(says(who, RENEWED_END)));
    sessions.mockImplementation(async ({ starting_after }: { starting_after?: string }) =>
      starting_after
        ? { data: [{ id: "cs_life", mode: "payment", payment_status: "paid", metadata: { type: "lifetime", userId: who.id } }], has_more: false }
        : { data: [{ id: "cs_other", mode: "subscription", payment_status: "paid", metadata: {} }], has_more: true },
    );
    expect((await check()).status).toBe(200);
    expect(await now(who)).toMatchObject({ lifetimeAccess: true, subscriptionPlan: "Lifetime" });
  });

  it("the page shows no start later than the end when Stripe can't be reached", async () => {
    await account({ lastBillingDate: date(RENEWED_END) });
    retrieve.mockRejectedValue(new Error("stripe is down"));
    expect((await page()).subscription).toMatchObject({
      currentPeriodStart: null,
      currentPeriodEnd: OLD_END,
      // Only Stripe knows whether it was told to stop.
      cancelAtPeriodEnd: null,
    });
  });

  it("a new plan starts the month's reports again, also when its first payment is late", async () => {
    const was = `sub_was_${S}_late`;
    const who = await account({ monthlyReportsUsed: 50 });
    await set(who, { subscriptionId: was, subscriptionStatus: "CANCELED" });
    const ended = says({ ...who, sub: was }, OLD_END, { status: "canceled" });
    holds(says(who, RENEWED_END, { status: "past_due" }), ended);
    await handleCheckoutCompleted(checkoutEvent(who));
    expect(await now(who)).toMatchObject({ subscriptionId: who.sub, subscriptionStatus: "PAST_DUE" });
    holds(says(who, RENEWED_END), ended);
    await handleSubscriptionUpdated(updatedEvent(who));
    expect(await now(who)).toMatchObject({ subscriptionStatus: "ACTIVE", monthlyReportsUsed: 0 });
  });

  it("someone signed in to an account that is gone changes no plan", async () => {
    const who = await account();
    signedIn.mockResolvedValue({ user: { id: "gone", email: who.email } });
    customers.mockResolvedValue({ data: [{ id: who.stripeCustomerId, metadata: {} }] });
    list.mockResolvedValue(listed(says(who, RENEWED_END, { metadata: {} })));
    expect((await cancel(request("/api/cancel-subscription", {}))).status).toBe(404);
    expect((await reactivate(request("/api/reactivate-subscription", {}))).status).toBe(404);
    expect(update).not.toHaveBeenCalled();
  });

  it("the return from checkout records that the plan began, once", async () => {
    const who = await account(NEW);
    session.mockResolvedValue(paid(who));
    holds(says(who, RENEWED_END));
    expect((await confirm(who)).status).toBe(200);
    expect((await confirm(who)).status).toBe(200);
    expect(await history(who)).toEqual([{ eventType: "SUBSCRIPTION_ACTIVATED" }]);
  });

  it.each([
    ["begins", "customer.subscription.created"],
    ["changes", "customer.subscription.updated"],
    ["is paid", "invoice.payment_succeeded"],
  ])("a subscription with nothing on it gives no plan when it %s", async (_what, type) => {
    const who = await account({ subscriptionStatus: "EXPIRED", creditsRemaining: 0 });
    const empty = says(who, null, { items: { data: [] } });
    holds(empty);
    await deliver(type, type.startsWith("invoice") ? invoiceOf(who) : empty);
    expect(await now(who)).toMatchObject({ subscriptionStatus: "EXPIRED", creditsRemaining: 0 });
  });

  it("a payment that came through brings an account that was behind up to date", async () => {
    const who = await account({ subscriptionStatus: "PAST_DUE" });
    holds(says(who, RENEWED_END));
    expect(await deliver("invoice.payment_succeeded", invoiceOf(who))).toBe(200);
    expect(await now(who)).toMatchObject({ subscriptionStatus: "ACTIVE", subscriptionEndsAt: date(RENEWED_END) });
  });

  it("a late failed payment writes the dates Stripe has now", async () => {
    const who = await account({ subscriptionStatus: "PAST_DUE" });
    invoice.mockResolvedValue(invoiceOf(who, { status: "paid" }));
    holds(says(who, RENEWED_END));
    await deliver("invoice.payment_failed", invoiceOf(who));
    expect(await now(who)).toMatchObject({ subscriptionStatus: "ACTIVE", subscriptionEndsAt: date(RENEWED_END) });
    holds(says(who, RENEWED_END, { status: "canceled", ended_at: OLD_END - DAY }));
    await deliver("invoice.payment_failed", invoiceOf(who));
    expect(await now(who)).toMatchObject({
      subscriptionStatus: "CANCELED",
      subscriptionEndsAt: date(OLD_END - DAY),
      nextBillingDate: null,
    });
  });

  it("a plan that ended did so the day Stripe says, not when word of it came", async () => {
    const who = await account();
    const ended = says(who, RENEWED_END, { status: "canceled", ended_at: OLD_END - 9 * DAY });
    holds(ended);
    expect(await deliver("customer.subscription.deleted", ended)).toBe(200);
    expect(await now(who)).toMatchObject({
      subscriptionStatus: "CANCELED",
      subscriptionEndsAt: date(OLD_END - 9 * DAY),
      nextBillingDate: null,
    });
    expect(endedEmail).toHaveBeenCalledTimes(1);
  });

  it("what Stripe said of the plan is kept when its price can't be read", async () => {
    const who = await account();
    holds(says(who, RENEWED_END, { status: "canceled", ended_at: OLD_END }));
    price.mockRejectedValue(new Error("timeout"));
    expect((await page()).subscription).toMatchObject({ id: who.sub, status: "canceled" });
    expect((await now(who)).subscriptionStatus).toBe("CANCELED");
  });

  it("an older answer that the plan runs is not written after a newer one that there is none", async () => {
    const who = await account(NEW);
    list.mockImplementationOnce(async () => {
      expect((await check()).status).toBe(404);
      return listed(says(who, RENEWED_END));
    });
    list.mockResolvedValue(listed());
    expect((await check()).status).toBe(404);
    expect(await now(who)).toMatchObject({ subscriptionId: null, subscriptionStatus: "TRIAL" });
  });

  it("a failed payment is told at the address on file now, with what is left to pay", async () => {
    const who = await account();
    const moved = `${S}-moved@test.local`;
    holds(says(who, OLD_END, { status: "past_due" }));
    invoice.mockImplementation(async () => {
      await set(who, { email: moved });
      return invoiceOf(who, { amount_remaining: 4000 });
    });
    await deliver("invoice.payment_failed", invoiceOf(who));
    expect(failedEmail).toHaveBeenCalledTimes(1);
    expect(failedEmail).toHaveBeenCalledWith(expect.objectContaining({ recipientEmail: moved, amount: "40.00" }));
  });

  it("a failed payment for a plan they gave up meanwhile is told to nobody", async () => {
    const who = await account();
    holds(says(who, OLD_END, { status: "past_due" }));
    invoice.mockImplementation(async () => {
      await set(who, { subscriptionId: `${who.sub}_next`, subscriptionStatus: "ACTIVE" });
      return invoiceOf(who);
    });
    await deliver("invoice.payment_failed", invoiceOf(who));
    expect(failedEmail).not.toHaveBeenCalled();
  });

  it.each([
    ["the page", () => page()],
    ["Stripe's word of it", (who: Account) => handleSubscriptionUpdated(updatedEvent(who))],
  ])("a plan changed to yearly on the same subscription is called that, by %s", async (_what, ask) => {
    const who = await account();
    holds(yearly(who));
    await ask(who);
    expect((await now(who)).subscriptionPlan).toBe("Yearly Plan");
  });

  it("a plan told to stop on a day of its own says so, and is taken up again by clearing that day", async () => {
    const who = await account();
    const stops = says(who, RENEWED_END, { cancel_at: OLD_END + DAY });
    holds(stops);
    expect((await page()).subscription).toMatchObject({ cancelAtPeriodEnd: true, endsAt: OLD_END + DAY });
    expect(await now(who)).toMatchObject({ subscriptionEndsAt: date(OLD_END + DAY), nextBillingDate: null });
    update.mockResolvedValue(says(who, RENEWED_END));
    expect((await reactivate(request("/api/reactivate-subscription", {}))).status).toBe(200);
    expect(update).toHaveBeenCalledWith(who.sub, { cancel_at: "" });
    expect((await now(who)).nextBillingDate).toEqual(date(RENEWED_END));
  });

  describe.each([
    ["stopping", (body: object) => cancel(request("/api/cancel-subscription", body))],
    ["taking up", (body: object) => reactivate(request("/api/reactivate-subscription", body))],
  ])("%s a plan", (_what, act) => {
    it("is refused when the page was showing another one", async () => {
      const who = await account();
      holds(says(who, RENEWED_END));
      update.mockResolvedValue(says(who, RENEWED_END));
      const res = await act({ subscriptionId: "sub_before" });
      expect(res.status).toBe(409);
      expect(JSON.stringify(await res.json())).toContain("Your plan has changed");
      expect(update).not.toHaveBeenCalled();
      expect((await act({ subscriptionId: who.sub })).status).toBe(200);
    });

    it("goes by the one being charged, not a paused one on file", async () => {
      const who = await account();
      const charged = says({ ...who, sub: `${who.sub}_charged` }, RENEWED_END);
      const paused = says(who, OLD_END, { status: "paused", created: 9 });
      holds(paused, charged);
      list.mockResolvedValue(listed(paused, charged));
      update.mockResolvedValue(charged);
      expect((await act({})).status).toBe(200);
      expect(update.mock.calls.map(([id]) => id)).toEqual([charged.id]);
    });

    it("is refused for one billed to another customer, though it names the account", async () => {
      const who = await account();
      holds(says(who, RENEWED_END, { customer: "cus_another" }));
      expect((await act({})).ok).toBe(false);
      expect(update).not.toHaveBeenCalled();
    });

    it("a product Stripe can't find is a fault, not a plan that isn't there", async () => {
      const who = await account();
      const byId = bareSeat(who);
      holds(byId);
      product.mockRejectedValue(Object.assign(new Error("No such product"), { code: "resource_missing" }));
      expect((await act({})).status).toBeGreaterThanOrEqual(500);
      session.mockResolvedValue(paid(who));
      expect((await confirm(who)).status).toBe(500);
    });
  });

  it("a plan checkout that names no subscription changes nothing", async () => {
    const who = await account(NEW);
    const sent = checkoutEvent(who);
    Object.assign(sent.data.object, { subscription: null, customer: `cus_new_${S}` });
    const before = await now(who);
    await handleCheckoutCompleted(sent);
    expect(await now(who)).toEqual(before);
    expect(receipt).not.toHaveBeenCalled();
  });

  it("a plan that begins counts when Stripe gives its customer whole", async () => {
    const who = await account(NEW);
    const plan = says(who, RENEWED_END, { metadata: {} });
    holds(plan);
    expect(await deliver("customer.subscription.created", { ...plan, customer: { id: who.stripeCustomerId } })).toBe(200);
    expect(await now(who)).toMatchObject({ subscriptionId: who.sub, subscriptionStatus: "ACTIVE" });
  });

  it("an add-on refunded in full leaves the plan as it is", async () => {
    const who = await account();
    await set(who, { subscriptionId: null });
    holds(bareSeat(who));
    invoice.mockResolvedValue(invoiceOf(who));
    await deliver("charge.refunded", {
      id: "ch_1",
      customer: who.stripeCustomerId,
      invoice: `in_${who.sub}`,
      amount: 1100,
      amount_refunded: 1100,
      refunded: true,
    });
    expect((await now(who)).subscriptionStatus).toBe("ACTIVE");
    expect(update).not.toHaveBeenCalled();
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
