/**
 * Each change of an account's subscription is on record once, whoever wrote
 * it, and the figures read it back. Against a real database; Stripe and the
 * emails are stand-ins. Runs when DATABASE_URL is set.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type Stripe from "stripe";

const { signedIn, held, list, session } = vi.hoisted(() => ({
  signedIn: vi.fn(),
  held: new Map<string, unknown>(),
  list: vi.fn(),
  session: vi.fn(),
}));
vi.mock("next-auth", () => ({ getServerSession: signedIn }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: vi.fn(async () => null) }));
vi.mock("@/lib/email", async (original) => ({
  ...(await original<typeof import("@/lib/email")>()),
  sendSubscriptionActivatedEmail: vi.fn(async () => undefined),
  sendSubscriptionCancelledEmail: vi.fn(async () => ({ data: { id: "m" } })),
}));
vi.mock("@/lib/stripe", async (original) => ({
  ...(await original<typeof import("@/lib/stripe")>()),
  stripe: {
    subscriptions: {
      retrieve: vi.fn(async (id: string) => {
        if (!held.has(id)) throw Object.assign(new Error("No such subscription"), { code: "resource_missing" });
        return structuredClone(held.get(id));
      }),
      cancel: vi.fn(async () => ({})),
      list,
    },
    checkout: { sessions: { retrieve: session } },
    customers: { list: vi.fn(async () => ({ data: [] })), retrieve: vi.fn() },
  },
}));

import { POST as checkActive } from "@/app/api/check-active-subscription/route";
import { POST as verify } from "@/app/api/verify-subscription/route";
import {
  endBasePlan,
  handleCheckoutCompleted,
  handleSubscriptionDeleted,
  handleSubscriptionUpdated,
} from "@/app/api/webhooks/stripe/route";
import { convertedTrial, movedSince, steadySince, undatedSince } from "@/lib/analytics/billing-figures";
import { changesIn, HISTORY_ENTRIES } from "@/lib/billing/subscription-history";
import { prisma } from "@/lib/prisma";
import { PRICING_CONFIG } from "@/lib/pricing";

const HAS_DB = !!process.env.DATABASE_URL;
const S = `hist-${Date.now().toString(36)}`;
const DAY = 86_400_000;
const NOW = Date.now();
const unix = (days: number) => Math.floor((NOW - days * DAY) / 1000);
const daysAgo = (days: number) => new Date(NOW - days * DAY);

describe.skipIf(!HAS_DB)("an account's subscription history", () => {
  const userIds: string[] = [];
  let count = 0;

  async function account(data: Record<string, unknown> = {}) {
    count += 1;
    const user = await prisma.user.create({
      data: {
        email: `${S}-${count}@test.local`,
        subscriptionStatus: "TRIAL",
        trialEndsAt: daysAgo(-5),
        stripeCustomerId: `cus_${S}_${count}`,
        createdAt: daysAgo(400),
        ...data,
      },
      select: { id: true, email: true, stripeCustomerId: true },
    });
    userIds.push(user.id);
    signedIn.mockResolvedValue({ user: { id: user.id, email: user.email } });
    return user;
  }
  type Account = Awaited<ReturnType<typeof account>>;

  const stripeHas = (who: Account, name: string, more: Record<string, unknown> = {}) => {
    const sub = {
      id: `sub_${who.id}_${name}`,
      customer: who.stripeCustomerId,
      status: "active",
      created: unix(3),
      start_date: unix(3),
      metadata: { userId: who.id },
      items: {
        data: [{
          price: { id: PRICING_CONFIG.prices.monthly, recurring: { interval: "month" } },
          current_period_end: unix(-27),
          current_period_start: unix(3),
        }],
      },
      ...more,
    };
    held.set(sub.id, sub);
    return sub as unknown as Stripe.Subscription;
  };
  let sent = 0;
  const event = (type: string, object: unknown, days = 0) =>
    ({ id: `evt_${S}_${++sent}`, type, created: unix(days), data: { object } }) as unknown as Stripe.Event;
  const paid = (who: Account, sub: Stripe.Subscription) => ({
    id: `cs_${sub.id}`, mode: "subscription", status: "complete", payment_status: "paid",
    amount_total: 9900, currency: "aud", customer: who.stripeCustomerId, subscription: sub.id,
    metadata: { userId: who.id },
  });
  const rows = (who: Account) =>
    prisma.subscriptionEvent.findMany({ where: { userId: who.id }, orderBy: { createdAt: "asc" }, take: 50 });
  const changes = async (who: Account) => changesIn(await rows(who)).map((change) => change.which);
  const post = (path: string, body: unknown = {}) =>
    new NextRequest(`http://localhost${path}`, { method: "POST", body: JSON.stringify(body) });

  beforeEach(() => {
    held.clear();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterAll(async () => {
    await prisma.notification.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.subscriptionEvent.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  it("keeps one beginning when the checkout, Stripe's update and both pages say so at once", async () => {
    const who = await account();
    const sub = stripeHas(who, "a", { trial_end: unix(-5) });
    list.mockResolvedValue({ data: [sub] });
    session.mockResolvedValue(paid(who, sub));
    const all = () => [
      handleCheckoutCompleted(event("checkout.session.completed", paid(who, sub))),
      handleSubscriptionUpdated(event("customer.subscription.updated", sub)),
      checkActive(post("/api/check-active-subscription")),
      verify(post("/api/verify-subscription", { sessionId: `cs_${sub.id}` })),
    ];
    // One that lost the race fails, and Stripe sends it again.
    await Promise.allSettled(all());
    await Promise.allSettled(all());
    expect(await changes(who)).toEqual(["began"]);
    const began = (await rows(who)).find((row) => row.eventType === "SUBSCRIPTION_ACTIVATED");
    expect(began?.payload).toMatchObject({
      previousStatus: "TRIAL", status: "ACTIVE", subscriptionId: sub.id,
      at: new Date(unix(3) * 1000).toISOString(),
      chargedFrom: new Date(unix(-5) * 1000).toISOString(),
    });
  });

  it.each([
    ["the check after paying", async (who: Account, sub: Stripe.Subscription) => {
      list.mockResolvedValue({ data: [sub] });
      await checkActive(post("/api/check-active-subscription"));
    }],
    ["the page Stripe returns to", async (who: Account, sub: Stripe.Subscription) => {
      session.mockResolvedValue(paid(who, sub));
      await verify(post("/api/verify-subscription", { sessionId: `cs_${sub.id}` }));
    }],
  ])("keeps the beginning %s is first to write", async (_which, write) => {
    const who = await account();
    await write(who, stripeHas(who, "a"));
    expect(await changes(who)).toEqual(["began"]);
  });

  it("calls a first subscription a first one, though a trial or an unpaid checkout ran out before it", async () => {
    const ranOut = await account({ subscriptionStatus: "EXPIRED", trialEndsAt: daysAgo(20), subscriptionId: `old_${S}` });
    const sub = stripeHas(ranOut, "a");
    await handleCheckoutCompleted(event("checkout.session.completed", paid(ranOut, sub)));
    expect((await rows(ranOut)).map((row) => row.eventType)).toEqual(["SUBSCRIPTION_ACTIVATED"]);

    const back = await account({ subscriptionStatus: "CANCELED", subscriptionId: `gone_${S}` });
    await handleCheckoutCompleted(event("checkout.session.completed", paid(back, stripeHas(back, "b"))));
    expect((await rows(back)).map((row) => row.eventType)).toEqual(["SUBSCRIPTION_REACTIVATED"]);
  });

  it("keeps one end for a refund and Stripe's word of it, on the day it ended", async () => {
    const who = await account({ subscriptionStatus: "ACTIVE", subscriptionId: "set below" });
    const sub = stripeHas(who, "a");
    await prisma.user.update({ where: { id: who.id }, data: { subscriptionId: sub.id }, select: { id: true } });
    await endBasePlan({ userId: who.id, subscription: sub, cause: "refund" });
    const stamped = async () =>
      (await prisma.user.findUniqueOrThrow({ where: { id: who.id }, select: { subscriptionEndsAt: true } })).subscriptionEndsAt;
    expect(await stamped()).toBeInstanceOf(Date);
    const ended = unix(0);
    await handleSubscriptionDeleted(event("customer.subscription.deleted", { ...sub, status: "canceled", ended_at: ended }));
    expect(await changes(who)).toEqual(["ended"]);
    // To the second Stripe says, which is the better word for it.
    expect(await stamped()).toEqual(new Date(ended * 1000));
  });

  it("keeps the end of the last one, when the next took its place before Stripe said so", async () => {
    const who = await account({ subscriptionStatus: "ACTIVE", trialEndsAt: daysAgo(90) });
    const old = stripeHas(who, "old", { status: "canceled", created: unix(80), start_date: unix(80), ended_at: unix(10) });
    await prisma.user.update({ where: { id: who.id }, data: { subscriptionId: old.id }, select: { id: true } });
    const next = stripeHas(who, "next");
    await handleCheckoutCompleted(event("checkout.session.completed", paid(who, next)));
    await handleSubscriptionDeleted(event("customer.subscription.deleted", old));
    const found = changesIn(await rows(who));
    expect(found.map(({ which, at }) => [which, at.getTime() / 1000])).toEqual([
      ["ended", unix(10)],
      ["began", unix(3)],
    ]);
  });

  it("keeps no end for a plan that was changed for another, with no day between", async () => {
    const who = await account({ subscriptionStatus: "ACTIVE", trialEndsAt: daysAgo(90) });
    const old = stripeHas(who, "old", { status: "canceled", created: unix(80), start_date: unix(80), ended_at: unix(2) });
    await prisma.user.update({ where: { id: who.id }, data: { subscriptionId: old.id }, select: { id: true } });
    await handleCheckoutCompleted(event("checkout.session.completed", paid(who, stripeHas(who, "next"))));
    expect(await changes(who)).toEqual([]);
  });

  it("keeps a change that an event already on record makes when it is sent again", async () => {
    const who = await account({ subscriptionStatus: "ACTIVE" });
    const sub = stripeHas(who, "a", { status: "past_due" });
    await prisma.user.update({ where: { id: who.id }, data: { subscriptionId: sub.id }, select: { id: true } });
    const first = event("customer.subscription.updated", sub);
    await handleSubscriptionUpdated(first);
    stripeHas(who, "a", { status: "unpaid" });
    await handleSubscriptionUpdated(first, true);
    expect(await changes(who)).toEqual(["owed", "ended"]);
  });

  it("reads it back in the database as it does on the page", async () => {
    const since = daysAgo(30);
    const entry = (eventType: string, days: number, payload?: Record<string, string>) => ({
      eventType, createdAt: daysAgo(days), ...(payload ? { payload } : {}),
    });
    const made = async (data: Record<string, unknown>, ...entries: ReturnType<typeof entry>[]) =>
      (await account({ trialEndsAt: daysAgo(90), ...data, subscriptionEvents: { create: entries } })).id;
    const steady = await made({ subscriptionStatus: "ACTIVE" }, entry("SUBSCRIPTION_ACTIVATED", 80));
    const undated = await made({ subscriptionStatus: "PAST_DUE" });
    const moved = await made({ subscriptionStatus: "ACTIVE" }, entry("CANCELED", 9), entry("SUBSCRIPTION_REACTIVATED", 5));
    const stamped = await made({ subscriptionStatus: "CANCELED", subscriptionEndsAt: daysAgo(3) });
    const refunded = await made({ subscriptionStatus: "CANCELED", subscriptionEndsAt: daysAgo(60) }, entry("CANCELED", 60));
    const older = await made({ subscriptionStatus: "EXPIRED" }, entry("TIER_CHANGED", 60, { previousStatus: "TRIAL", stripeStatus: "active" }));
    const never = await made({ subscriptionStatus: "CANCELED", subscriptionId: `n_${S}` },
      entry("CANCELED", 60, { previousStatus: "TRIAL", status: "CANCELED", stripeStatus: "canceled" }));
    const lifetime = await made({ subscriptionStatus: "ACTIVE", lifetimeAccess: true });
    const ids = [steady, undated, moved, stamped, refunded, older, never, lifetime];
    const among = async (where: object) =>
      (await prisma.user.findMany({ where: { AND: [{ id: { in: ids } }, where] }, select: { id: true }, take: 50 }))
        .map(({ id }) => id).sort();
    expect(await among(steadySince(since))).toEqual([steady, undated].sort());
    expect(await among(undatedSince(since))).toEqual([undated]);
    expect(await among(movedSince(since))).toEqual([moved, stamped].sort());
    expect(await among(convertedTrial(new Date()))).toEqual([steady, undated, moved, refunded, older, lifetime].sort());
    const [{ subscriptionEvents }] = await prisma.user.findMany({
      where: { id: moved }, select: { subscriptionEvents: HISTORY_ENTRIES }, take: 1,
    });
    expect(changesIn(subscriptionEvents).map((change) => change.which)).toEqual(["ended", "began"]);
  });
});
