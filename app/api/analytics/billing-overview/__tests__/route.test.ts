import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.hoisted(() => vi.fn());
const verifyAdminFromDb = vi.hoisted(() => vi.fn());
const verifyPlatformSupportOperator = vi.hoisted(() => vi.fn());
const userGroupBy = vi.hoisted(() => vi.fn());
const userCount = vi.hoisted(() => vi.fn());
const userAggregate = vi.hoisted(() => vi.fn());
const addonPurchaseAggregate = vi.hoisted(() => vi.fn());
const addonPurchaseFindMany = vi.hoisted(() => vi.fn());
const queryRaw = vi.hoisted(() => vi.fn());
const userFindMany = vi.hoisted(() => vi.fn());
const transaction = vi.hoisted(() => vi.fn((reads: Promise<unknown>[], _options?: unknown) => Promise.all(reads)));

vi.mock("next-auth", () => ({ getServerSession }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/admin-auth", () => ({
  verifyAdminFromDb,
  verifyPlatformSupportOperator,
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { groupBy: userGroupBy, count: userCount, aggregate: userAggregate, findMany: userFindMany },
    addonPurchase: {
      aggregate: addonPurchaseAggregate,
      findMany: addonPurchaseFindMany,
    },
    $queryRaw: queryRaw,
    $transaction: transaction,
  },
}));

// lib/ios-billing-guard is deliberately NOT mocked. The iOS control below is
// only worth having if it exercises the real header check.
import { GET } from "../route";
import { matches } from "@/lib/__tests__/helpers/where-matches";

function request(headers: Record<string, string> = {}) {
  return new NextRequest("http://localhost/api/analytics/billing-overview", {
    method: "GET",
    headers,
  });
}

function expectNoBillingDataRead() {
  expect(userGroupBy).not.toHaveBeenCalled();
  expect(userCount).not.toHaveBeenCalled();
  expect(userAggregate).not.toHaveBeenCalled();
  expect(addonPurchaseAggregate).not.toHaveBeenCalled();
  expect(addonPurchaseFindMany).not.toHaveBeenCalled();
  expect(queryRaw).not.toHaveBeenCalled();
  expect(userFindMany).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  getServerSession.mockResolvedValue({ user: { id: "admin-A" } });
  verifyAdminFromDb.mockResolvedValue({
    response: null,
    user: { id: "admin-A", role: "ADMIN", organizationId: "org-A" },
  });
  verifyPlatformSupportOperator.mockReturnValue({ response: null });
});

describe("GET /api/analytics/billing-overview", () => {
  it("refuses a tenant admin who is not platform-support staff", async () => {
    // Every self-serve signup is the ADMIN of its own organisation (RA-7592),
    // so the admin gate alone exposes platform MRR, churn, credit balances and
    // other tenants' purchaser names and emails.
    verifyPlatformSupportOperator.mockReturnValue({
      response: new Response(JSON.stringify({ error: "Forbidden" }), {
        status: 403,
      }),
    });

    const response = await GET(request());

    expect(response.status).toBe(403);
    expectNoBillingDataRead();
  });

  it("refuses the iOS Capacitor shell before it authenticates anyone", async () => {
    // RA-1842 Path B — Apple guideline 3.1.1 rejected build 1.0(3) over paid
    // content in the shell. The header is injected only by CapacitorFetchInit,
    // so a browser on the same device is unaffected.
    const response = await GET(request({ "x-capacitor-platform": "ios" }));

    expect(response.status).toBe(403);
    expect(getServerSession).not.toHaveBeenCalled();
    expectNoBillingDataRead();
  });

  it("lets a browser on the same device through the iOS guard", async () => {
    // The paired half of the control above: without the Capacitor header the
    // guard must not fire, or the 403 proves nothing about the header check.
    verifyPlatformSupportOperator.mockReturnValue({
      response: new Response(JSON.stringify({ error: "Forbidden" }), {
        status: 403,
      }),
    });

    const response = await GET(request({ "user-agent": "Safari/iPad" }));

    expect(response.status).toBe(403);
    // Reached the auth layer rather than being stopped at the shell guard.
    expect(getServerSession).toHaveBeenCalled();
    expect(verifyPlatformSupportOperator).toHaveBeenCalled();
  });
});

describe("what the panel counts", () => {
  const NOW = new Date();
  const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000);
  const user = (over: Record<string, unknown>) => ({
    id: "u", subscriptionStatus: null, subscriptionPlan: null, subscriptionId: null,
    trialEndsAt: null, subscriptionEndsAt: null, updatedAt: NOW, createdAt: daysAgo(400), lifetimeAccess: false,
    subscriptionEvents: [] as Array<{ eventType: string; createdAt: Date; payload?: Record<string, string | null> }>, ...over,
  });
  const event = (eventType: string) => (days: number) => ({ eventType, createdAt: daysAgo(days) });
  const started = event("SUBSCRIPTION_ACTIVATED");
  const returned = event("SUBSCRIPTION_REACTIVATED");
  const ended = event("CANCELED");
  /** A change of status, as the webhook records it. */
  const changed = (previousStatus: string, stripeStatus: string) => (days: number) => ({
    eventType: "TIER_CHANGED", createdAt: daysAgo(days), payload: { previousStatus, stripeStatus },
  });
  /** The same, as it is kept now: both statuses, and when Stripe says it happened. */
  const change = (previousStatus: string, status: string, more: Record<string, string> = {}) => (days: number) => ({
    eventType: status === "CANCELED" ? "CANCELED" : previousStatus === status ? "TIER_CHANGED" : "SUBSCRIPTION_ACTIVATED",
    createdAt: daysAgo(days),
    payload: { previousStatus, status, at: daysAgo(days).toISOString(), ...more } as Record<string, string | null>,
  });
  const over = async (users: Array<ReturnType<typeof user>>) => {
    type Where = { where?: Record<string, unknown> };
    userCount.mockImplementation(async ({ where }: Where = {}) => users.filter((u) => matches(u, where)).length);
    userGroupBy.mockImplementation(async ({ by: [field], where }: Where & { by: [keyof (typeof users)[number]] }) => {
      const rows = users.filter((u) => matches(u, where));
      return [...new Set(rows.map((r) => r[field]))].map((value) => ({
        [field]: value, _count: { id: rows.filter((r) => r[field] === value).length },
      }));
    });
    // Only the events the query asks for come back with an account.
    type Events = { select?: { subscriptionEvents?: Where & { select?: Record<string, boolean> } } };
    userFindMany.mockImplementation(async ({ where, select }: Where & Events = {}) =>
      users.filter((u) => matches(u, where)).map((u) => ({
        ...u, subscriptionEvents: u.subscriptionEvents.filter((e) => matches(e, select?.subscriptionEvents?.where))
          .map((e) => Object.fromEntries(Object.entries(e).filter(([key]) => select?.subscriptionEvents?.select?.[key])))
          // In no order of their own: whoever reads them has to ask, or to sort.
          .reverse(),
      })),
    );
    userAggregate.mockResolvedValue({ _sum: { totalCreditsUsed: 0, creditsRemaining: 0 } });
    addonPurchaseAggregate.mockResolvedValue({ _sum: { amount: 0 }, _count: { id: 0 } });
    addonPurchaseFindMany.mockResolvedValue([]);
    queryRaw.mockResolvedValue([]);
    vi.resetModules();
    const { GET: fresh } = await import("../route");
    return (await fresh(request())).json();
  };
  const on = (subscriptionPlan: string | null) => user({ subscriptionStatus: "ACTIVE", subscriptionPlan });

  it("prices every active plan by its interval, whatever the rest of its name", async () => {
    const { mrr, subscriptions } = await over([
      on("Monthly Plan"), on("Monthly Plan - 50 Reports"), on("Yearly Plan"),
      on("Yearly Plan - 70 Reports/Month"), on("Lifetime"), on(null),
    ]);
    expect(mrr).toMatchObject({ total: 396, monthly: 198, yearly: 198 });
    // Every active subscriber is in one of the three.
    expect(subscriptions.byPlan).toEqual({ monthly: 2, yearly: 2, other: 2 });
    expect(subscriptions.active).toBe(6);
  });

  it("dates a cancellation by when it ended, not by the last edit", async () => {
    const { metrics } = await over([
      user({ subscriptionStatus: "CANCELED", subscriptionEndsAt: daysAgo(3), updatedAt: daysAgo(3) }),
      user({ subscriptionStatus: "CANCELED", subscriptionEndsAt: daysAgo(200), updatedAt: NOW }),
    ]);
    expect(metrics.canceledLast30Days).toBe(1);
  });

  it("measures conversion over the trials that are over", async () => {
    const { metrics } = await over([
      user({ subscriptionStatus: "ACTIVE", trialEndsAt: daysAgo(5), subscriptionId: "a" }),
      // Subscribed before the trial ran out.
      user({ subscriptionStatus: "ACTIVE", trialEndsAt: daysAgo(-5), subscriptionId: "b" }),
      // Subscribed, then left.
      user({ subscriptionStatus: "CANCELED", trialEndsAt: daysAgo(90), subscriptionId: "c" }),
      // Never did: once marked expired, once not yet.
      user({ subscriptionStatus: "EXPIRED", trialEndsAt: daysAgo(5) }),
      user({ subscriptionStatus: "TRIAL", trialEndsAt: daysAgo(1) }),
      // Began a checkout and never paid, which leaves an id behind.
      user({ subscriptionStatus: "EXPIRED", trialEndsAt: daysAgo(5), subscriptionId: "f" }),
      user({ subscriptionStatus: "TRIAL", trialEndsAt: daysAgo(5), subscriptionId: "g" }),
      // Did subscribe, by its history, and has since run out.
      user({ subscriptionStatus: "EXPIRED", trialEndsAt: daysAgo(90), subscriptionId: "h", subscriptionEvents: [started(80)] }),
      // Not in the group: still on trial, and never had one.
      user({ subscriptionStatus: "TRIAL", trialEndsAt: daysAgo(-9) }),
      user({ subscriptionStatus: "CANCELED", subscriptionId: "d" }),
      user({ subscriptionStatus: "ACTIVE", subscriptionId: "e" }),
    ]);
    expect(metrics.conversionRate).toBe(50);
  });

  it("measures churn over those subscribed at the start, and counts each who left", async () => {
    const { metrics } = await over([
      // Subscribed at the start, and still.
      user({ subscriptionStatus: "ACTIVE", subscriptionEvents: [started(200)] }),
      user({ subscriptionStatus: "PAST_DUE" }),
      // Left, and came back.
      user({ subscriptionStatus: "ACTIVE", subscriptionEvents: [started(200), ended(20), returned(5)] }),
      // Left, with no history kept.
      user({ subscriptionStatus: "CANCELED", subscriptionEndsAt: daysAgo(3) }),
      // Joined since, and one of them has left again: neither was there to lose.
      user({ subscriptionStatus: "ACTIVE", createdAt: daysAgo(10), subscriptionEvents: [started(9)] }),
      user({ subscriptionStatus: "ACTIVE", subscriptionEvents: [started(9)] }),
      user({ subscriptionStatus: "CANCELED", subscriptionEndsAt: daysAgo(2), subscriptionEvents: [started(9), ended(2)] }),
      // Left long ago.
      user({ subscriptionStatus: "CANCELED", subscriptionEndsAt: daysAgo(90), subscriptionEvents: [started(200), ended(90)] }),
    ]);
    expect(metrics.canceledLast30Days).toBe(3);
    expect(metrics.churnRate).toBe(50);
  });

  it("counts an end recorded twice, or again later, once", async () => {
    const { metrics } = await over([
      user({ subscriptionStatus: "ACTIVE", subscriptionEvents: [started(200)] }),
      // Ended before the thirty days, and recorded again within them.
      user({ subscriptionStatus: "CANCELED", subscriptionEndsAt: daysAgo(3), subscriptionEvents: [started(200), ended(40), ended(3)] }),
    ]);
    expect(metrics).toMatchObject({ canceledLast30Days: 0, churnRate: 0 });
  });

  it("says how many subscribers have no start on record", async () => {
    const { metrics } = await over([
      user({ subscriptionStatus: "ACTIVE" }), user({ subscriptionStatus: "PAST_DUE" }),
      user({ subscriptionStatus: "ACTIVE", subscriptionEvents: [started(9)] }), user({ subscriptionStatus: "TRIAL" }),
    ]);
    expect(metrics.undatedSubscribers).toBe(2);
  });

  it("counts a trial marked expired before its last day as over", async () => {
    const { metrics } = await over([
      user({ subscriptionStatus: "EXPIRED", trialEndsAt: daysAgo(-5) }),
      user({ subscriptionStatus: "ACTIVE", trialEndsAt: daysAgo(5), subscriptionId: "a" }),
    ]);
    expect(metrics.conversionRate).toBe(50);
  });

  it("never passes 100% when everyone who left joined since", async () => {
    const { metrics } = await over([
      user({ subscriptionStatus: "CANCELED", subscriptionEndsAt: daysAgo(2), subscriptionEvents: [started(9), ended(2)] }),
    ]);
    expect(metrics).toMatchObject({ canceledLast30Days: 1, churnRate: 0 });
  });

  it("doesn't count an account made since as subscribed at the start, whatever its history holds", async () => {
    const { metrics } = await over([
      // Only its end is on record.
      user({ subscriptionStatus: "CANCELED", createdAt: daysAgo(10), subscriptionEndsAt: daysAgo(2), subscriptionEvents: [ended(2)] }),
    ]);
    expect(metrics).toMatchObject({ canceledLast30Days: 1, churnRate: 0 });
  });

  it("adds up what is charged now, and gives on its own what starts when free days end", async () => {
    const monthly = { subscriptionStatus: "ACTIVE", subscriptionPlan: "Monthly Plan", subscriptionId: "s" };
    const { mrr, arr, committed, subscriptions } = await over([
      // Subscribed in the trial: Stripe's first period is what is left of it.
      user({ ...monthly, trialEndsAt: daysAgo(-40), subscriptionEndsAt: daysAgo(-40) }),
      // Charged at once, though the trial they left had days to run.
      user({ ...monthly, trialEndsAt: daysAgo(-5), subscriptionEndsAt: daysAgo(-30) }),
      // Their free days have ended.
      user({ ...monthly, trialEndsAt: daysAgo(1), subscriptionEndsAt: daysAgo(-29) }),
    ]);
    expect(mrr.total).toBe(198);
    expect(arr.total).toBe(198 * 12);
    expect(committed).toEqual({ count: 1, monthly: 99 });
    expect(subscriptions).toMatchObject({ active: 3, byPlan: { monthly: 2 } });
  });

  it("counts a subscription that stopped being paid, or was paused, as one that left", async () => {
    const { metrics } = await over([
      user({ subscriptionStatus: "ACTIVE", subscriptionEvents: [started(200)] }),
      user({ subscriptionStatus: "EXPIRED", subscriptionEvents: [started(200), changed("PAST_DUE", "unpaid")(6)] }),
      user({ subscriptionStatus: "EXPIRED", subscriptionEvents: [started(200), changed("ACTIVE", "paused")(6)] }),
      // Ran out before the thirty days: not there to lose.
      user({ subscriptionStatus: "EXPIRED", subscriptionEvents: [started(200), changed("PAST_DUE", "unpaid")(50)] }),
      // Ran out before them and was paid again in them.
      user({
        subscriptionStatus: "ACTIVE",
        subscriptionEvents: [started(200), changed("ACTIVE", "unpaid")(50), changed("EXPIRED", "active")(9)],
      }),
      // Only behind on a payment, and then caught up.
      user({ subscriptionStatus: "ACTIVE", subscriptionEvents: [started(200), changed("PAST_DUE", "active")(4)] }),
      // A trial that ran out was never subscribed.
      user({ subscriptionStatus: "EXPIRED", trialEndsAt: daysAgo(4), subscriptionEndsAt: daysAgo(4) }),
    ]);
    expect(metrics).toMatchObject({ canceledLast30Days: 2, churnRate: 50 });
  });

  it("counts one that ran out before the thirty days as gone at their start, though nothing recorded it", async () => {
    const { metrics } = await over([
      user({ subscriptionStatus: "ACTIVE", subscriptionEvents: [started(200)] }),
      user({ subscriptionStatus: "CANCELED", subscriptionEndsAt: daysAgo(2), subscriptionEvents: [started(200)] }),
      user({ subscriptionStatus: "EXPIRED", subscriptionEndsAt: daysAgo(50), subscriptionEvents: [started(200)] }),
      user({ subscriptionStatus: "CANCELED", subscriptionEndsAt: daysAgo(50), subscriptionEvents: [started(200)] }),
    ]);
    expect(metrics).toMatchObject({ canceledLast30Days: 1, churnRate: 50 });
  });

  it("leaves out of those without a start an account that wasn't here at the start", async () => {
    const { metrics } = await over([
      user({ subscriptionStatus: "ACTIVE" }), user({ subscriptionStatus: "ACTIVE", createdAt: daysAgo(10) }),
    ]);
    expect(metrics.undatedSubscribers).toBe(1);
  });

  it("counts as converted a trial whose subscription is on record only as the change that ended it", async () => {
    const { metrics } = await over([
      user({ subscriptionStatus: "EXPIRED", trialEndsAt: daysAgo(90), subscriptionEvents: [changed("PAST_DUE", "unpaid")(6)] }),
      user({ subscriptionStatus: "EXPIRED", trialEndsAt: daysAgo(90), subscriptionEvents: [changed("TRIAL", "incomplete")(6)] }),
    ]);
    expect(metrics.conversionRate).toBe(50);
  });

  it("counts an end noticed without an entry for it", async () => {
    const { metrics } = await over([
      user({ subscriptionStatus: "ACTIVE", subscriptionEvents: [started(200)] }),
      user({ subscriptionStatus: "EXPIRED", subscriptionEndsAt: daysAgo(3), subscriptionEvents: [started(200)] }),
    ]);
    expect(metrics).toMatchObject({ canceledLast30Days: 1, churnRate: 50 });
  });

  it("reads every count as the database stood at one moment", async () => {
    await over([]);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(transaction.mock.calls[0][1]).toEqual({ isolationLevel: "RepeatableRead" });
    // Nothing is counted outside it.
    // Nothing but the trend, which has no part in the other figures.
    expect(transaction.mock.calls[0][0]).toHaveLength(
      [userCount, userGroupBy, userAggregate, userFindMany, addonPurchaseAggregate, addonPurchaseFindMany]
        .reduce((calls, read) => calls + read.mock.calls.length, 0),
    );
  });

  it("gives every other figure when the trend can't be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await over([]);
    queryRaw.mockImplementation(() => Promise.reject(new Error("timed out")));
    vi.resetModules();
    const { GET: fresh } = await import("../route");
    const answer = await fresh(request());
    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({ revenueTrend: null, mrr: { total: 0 } });
  });

  it("knows the monthly price by the name Stripe has for it", async () => {
    expect((await over([on("Base")])).mrr.total).toBe(99);
  });

  it("counts lifetime access as active, but not as revenue to come or a subscriber who could leave", async () => {
    const { mrr, committed, subscriptions, metrics } = await over([
      // Given by hand, with the monthly plan's name and a year's dates.
      user({
        subscriptionStatus: "ACTIVE", subscriptionPlan: "Monthly Plan", lifetimeAccess: true,
        trialEndsAt: daysAgo(-365), subscriptionEndsAt: daysAgo(-30),
      }),
      on("Monthly Plan"),
    ]);
    expect(mrr.total).toBe(99);
    expect(committed.count).toBe(0);
    expect(subscriptions).toMatchObject({ active: 2, byPlan: { monthly: 1, other: 1 } });
    expect(metrics.undatedSubscribers).toBe(1);
  });

  it("goes by when Stripe starts charging, when that is on record", async () => {
    const monthly = { subscriptionStatus: "ACTIVE", subscriptionPlan: "Monthly Plan" };
    const from = (days: number) => ({ chargedFrom: daysAgo(days).toISOString() });
    const { mrr, committed } = await over([
      // Stripe gave no period. Their free days run a day past the trial.
      user({ ...monthly, trialEndsAt: daysAgo(0.5), subscriptionEvents: [change("TRIAL", "ACTIVE", from(-0.5))(20)] }),
      // Free days over: charged since.
      user({ ...monthly, trialEndsAt: daysAgo(2), subscriptionEndsAt: daysAgo(-1), subscriptionEvents: [change("TRIAL", "ACTIVE", from(1))(20)] }),
      // Nothing on record, and Stripe's two days past the trial.
      user({ ...monthly, trialEndsAt: daysAgo(-1), subscriptionEndsAt: daysAgo(-2) }),
    ]);
    expect(mrr.total).toBe(99);
    expect(committed.count).toBe(2);
  });

  it("dates a change by when Stripe says it happened, not when it was heard of", async () => {
    const late = (change: ReturnType<ReturnType<typeof event>>) => ({ ...change, createdAt: daysAgo(1) });
    const { metrics } = await over([
      user({ subscriptionStatus: "ACTIVE", subscriptionEvents: [change("TRIAL", "ACTIVE")(200)] }),
      // Ended before the thirty days, and heard of in them.
      user({
        subscriptionStatus: "CANCELED", subscriptionEndsAt: daysAgo(1),
        subscriptionEvents: [change("TRIAL", "ACTIVE")(200), late(change("ACTIVE", "CANCELED")(50))],
      }),
    ]);
    expect(metrics).toMatchObject({ canceledLast30Days: 0, churnRate: 0 });
  });

  it("follows one that stopped, came back behind on a payment, and was paid", async () => {
    const { metrics } = await over([
      user({
        subscriptionStatus: "ACTIVE",
        subscriptionEvents: [
          change("TRIAL", "ACTIVE")(200), change("ACTIVE", "EXPIRED")(50),
          change("EXPIRED", "PAST_DUE")(40), change("PAST_DUE", "ACTIVE")(20),
        ],
      }),
    ]);
    expect(metrics).toMatchObject({ canceledLast30Days: 0, churnRate: 0, undatedSubscribers: 0 });
  });

  it("counts an end that was only stamped, after they had come back", async () => {
    const { metrics } = await over([
      user({
        subscriptionStatus: "CANCELED", subscriptionEndsAt: daysAgo(3),
        subscriptionEvents: [started(200), ended(90), returned(60)],
      }),
    ]);
    expect(metrics).toMatchObject({ canceledLast30Days: 1, churnRate: 100 });
  });

  it("says of those who left, too, that they have no start on record", async () => {
    const { metrics } = await over([
      user({ subscriptionStatus: "CANCELED", subscriptionEndsAt: daysAgo(3) }),
      user({ subscriptionStatus: "CANCELED", subscriptionEndsAt: daysAgo(3), subscriptionEvents: [ended(3)] }),
      user({ subscriptionStatus: "ACTIVE", subscriptionEvents: [change("PAST_DUE", "ACTIVE")(9)] }),
    ]);
    expect(metrics.undatedSubscribers).toBe(3);
  });

  it("tells who subscribed from who only tried to", async () => {
    const trialEndsAt = daysAgo(90);
    const { metrics } = await over([
      // Refunded, with no subscription's id on the account.
      user({ subscriptionStatus: "CANCELED", trialEndsAt, subscriptionEvents: [ended(40)] }),
      // On record only as a change, from before both statuses were kept.
      user({ subscriptionStatus: "EXPIRED", trialEndsAt, subscriptionEvents: [changed("TRIAL", "active")(80)] }),
      // A checkout that was never paid, and then deleted.
      user({ subscriptionStatus: "CANCELED", trialEndsAt, subscriptionId: "a", subscriptionEvents: [change("TRIAL", "CANCELED")(40)] }),
      // What an unpaid checkout bought.
      user({ subscriptionStatus: "EXPIRED", trialEndsAt, subscriptionEvents: [change("TRIAL", "TRIAL")(40)] }),
    ]);
    expect(metrics).toMatchObject({ conversionRate: 50, canceledLast30Days: 0 });
  });
});
