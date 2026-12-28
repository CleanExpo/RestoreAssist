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

vi.mock("next-auth", () => ({ getServerSession }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/admin-auth", () => ({
  verifyAdminFromDb,
  verifyPlatformSupportOperator,
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { groupBy: userGroupBy, count: userCount, aggregate: userAggregate },
    addonPurchase: {
      aggregate: addonPurchaseAggregate,
      findMany: addonPurchaseFindMany,
    },
    $queryRaw: queryRaw,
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
    trialEndsAt: null, subscriptionEndsAt: null, updatedAt: NOW, ...over,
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
      // Not in the group: still on trial, and never had one.
      user({ subscriptionStatus: "TRIAL", trialEndsAt: daysAgo(-9) }),
      user({ subscriptionStatus: "CANCELED", subscriptionId: "d" }),
      user({ subscriptionStatus: "ACTIVE", subscriptionId: "e" }),
    ]);
    expect(metrics.conversionRate).toBe(60);
  });
});
