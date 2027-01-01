import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  verifyAdminFromDb,
  verifyPlatformSupportOperator,
} from "@/lib/admin-auth";
import { rejectIfIOSCapacitor } from "@/lib/ios-billing-guard";
import {
  addonChange,
  churn,
  convertedTrial,
  endedTrial,
  movedSince,
  notYetCharged,
  perhapsFree,
  recurringRevenue,
  steadySince,
  SUBSCRIPTION_HISTORY,
  undatedSince,
} from "@/lib/analytics/billing-figures";
import { HISTORY_ENTRIES } from "@/lib/billing/subscription-history";
import { fromException } from "@/lib/api-errors";
import { reportError } from "@/lib/observability";

// RA-1320 — module-scope response cache. billing-overview fires 11
// parallel queries, 3 of which groupBy/aggregate over the full User
// table. At 100k users each admin-dashboard refresh is expensive and
// connection-pool-heavy. Cache the response for 60s so repeated admin
// refreshes share a single computation. Cache is stale-while-revalidate
// would be better but this module has no Redis dependency — 60s
// in-memory is the Pareto-optimal mitigation.
type CachedResponse = { data: unknown; expiresAt: number };
let cachedResponse: CachedResponse | null = null;
const CACHE_TTL_MS = 60_000;

export async function GET(request: NextRequest) {
  try {
    // RA-1842 Path B — Apple guideline 3.1.1. This response carries MRR,
    // subscription status and credit balances, which is the paid-content
    // surface that got build 1.0(3) rejected. Keyed on the Capacitor header,
    // so it blocks the iOS shell only; a browser on the same device is
    // unaffected.
    const blocked = rejectIfIOSCapacitor(request);
    if (blocked) return blocked;

    const session = await getServerSession(authOptions);
    const auth = await verifyAdminFromDb(session);
    if (auth.response) return auth.response;
    // Tenant ADMIN is every self-registered owner (RA-7592). This returns
    // platform MRR, churn, trial expiry and credit balances, plus the name and
    // email of other tenants' add-on purchasers. Platform-support staff only.
    const operator = await verifyPlatformSupportOperator(auth);
    if (operator.response) return operator.response;

    // RA-1320 — serve from cache if fresh
    if (cachedResponse && cachedResponse.expiresAt > Date.now()) {
      return NextResponse.json(cachedResponse.data, {
        headers: { "X-Cache": "HIT" },
      });
    }

    const now = new Date();
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const sixtyDaysAgo = new Date(now.getTime() - 60 * 24 * 60 * 60 * 1000);

    // Every count is read from the database as it stood at one moment. Read one
    // by one, a person who subscribed in between is in one group and not the other.
    const [
      subscriptionCounts,
      activePlans,
      lifetimeCount,
      subscribedInTrial,
      trialsExpiringSoon,
      movedAccounts,
      steadyCount,
      steadyUndated,
      endedTrials,
      convertedTrials,
      addonRevenue,
      addonRevenuePrev,
      recentAddons,
      totalUsers,
      creditStats,
    ] = await prisma.$transaction([
      // Subscription distribution
      prisma.user.groupBy({
        by: ["subscriptionStatus"],
        orderBy: { subscriptionStatus: "asc" },
        _count: { id: true },
        where: { subscriptionStatus: { not: null } },
      }),

      // Active subscribers by the plan name Stripe gave them
      prisma.user.groupBy({
        by: ["subscriptionPlan"],
        orderBy: { subscriptionPlan: "asc" },
        _count: { id: true },
        where: { subscriptionStatus: "ACTIVE", lifetimeAccess: false },
      }),

      // Lifetime access is bought once, whatever plan's name is on the account
      prisma.user.count({ where: { subscriptionStatus: "ACTIVE", lifetimeAccess: true } }),

      // Those of them whose trial still has days to run, who may not have been charged
      prisma.user.findMany({
        where: perhapsFree(now),
        select: {
          subscriptionPlan: true,
          trialEndsAt: true,
          subscriptionEndsAt: true,
          subscriptionEvents: HISTORY_ENTRIES,
        },
      }),

      // RA-1330 — previously fetched up to 1000 trial users just to
      // count those expiring in the next 7 days. Replace with a direct
      // count query so we transfer one scalar instead of up to 1000
      // rows × 3 fields each on every billing-overview page load.
      prisma.user.count({
        where: {
          subscriptionStatus: "TRIAL",
          trialEndsAt: {
            gt: now,
            lte: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
          },
        },
      }),

      // When subscriptions began and ended, for the accounts something happened
      // to in the thirty days. The rest only need counting.
      prisma.user.findMany({ where: movedSince(thirtyDaysAgo), select: SUBSCRIPTION_HISTORY }),
      prisma.user.count({ where: steadySince(thirtyDaysAgo) }),
      prisma.user.count({ where: undatedSince(thirtyDaysAgo) }),

      // Trial conversion: of the trials that are over, how many subscribed. One
      // group for both counts; a trial still running has not decided yet.
      prisma.user.count({ where: endedTrial(now) }),
      prisma.user.count({ where: convertedTrial(now) }),

      // Add-on revenue (completed purchases, last 30 days)
      prisma.addonPurchase.aggregate({
        _sum: { amount: true },
        _count: { id: true },
        where: {
          status: "COMPLETED",
          purchasedAt: { gte: thirtyDaysAgo },
        },
      }),

      // Add-on revenue (previous 30 days for comparison)
      prisma.addonPurchase.aggregate({
        _sum: { amount: true },
        where: {
          status: "COMPLETED",
          purchasedAt: { gte: sixtyDaysAgo, lt: thirtyDaysAgo },
        },
      }),

      // Recent add-on purchases (last 10)
      prisma.addonPurchase.findMany({
        where: { status: "COMPLETED" },
        orderBy: { purchasedAt: "desc" },
        take: 10,
        select: {
          addonName: true,
          amount: true,
          currency: true,
          purchasedAt: true,
          user: { select: { name: true, email: true } },
        },
      }),

      // Total registered users
      prisma.user.count(),

      // Credit usage aggregate
      prisma.user.aggregate({
        _sum: {
          totalCreditsUsed: true,
          creditsRemaining: true,
        },
        where: {
          subscriptionStatus: { in: ["ACTIVE", "TRIAL"] },
        },
      }),
    ], { isolationLevel: "RepeatableRead" });

    // Add-on purchases by month, last 6 months. Read on its own: if it fails,
    // the figures above still stand, and the answer says it is missing.
    const monthlyRevenueTrend = await prisma.$queryRaw<
      Array<{ month: string; addon_revenue: number; purchase_count: bigint }>
    >`
      SELECT
        to_char("purchasedAt", 'YYYY-MM') as month,
        SUM(amount) as addon_revenue,
        COUNT(*) as purchase_count
      FROM "AddonPurchase"
      WHERE status = 'COMPLETED'
        AND "purchasedAt" >= NOW() - INTERVAL '6 months'
      GROUP BY to_char("purchasedAt", 'YYYY-MM')
      ORDER BY month ASC
    `.catch((error: unknown) => {
      reportError(error instanceof Error ? error : new Error(String(error)), { stage: "billing-overview:trend" });
      return null;
    });

    // Somebody who has subscribed but pays nothing until their free days end
    // brings nothing in yet: what they have agreed to is given on its own.
    const waiting = subscribedInTrial.filter((account) => notYetCharged(account, now));
    const committed = recurringRevenue(waiting.map((account) => ({ name: account.subscriptionPlan, count: 1 })));
    const recurring = recurringRevenue([
      ...activePlans.map((plan) => ({ name: plan.subscriptionPlan, count: plan._count.id })),
      ...waiting.map((account) => ({ name: account.subscriptionPlan, count: -1 })),
      { name: null, count: lifetimeCount },
    ]);
    const totalMRR = recurring.monthly.revenue + recurring.yearly.revenue;

    // Calculate ARR
    const totalARR = totalMRR * 12;

    // Subscription distribution map
    const statusMap: Record<string, number> = {};
    for (const item of subscriptionCounts) {
      if (item.subscriptionStatus) {
        statusMap[item.subscriptionStatus] = item._count.id;
      }
    }

    const activeCount = statusMap["ACTIVE"] || 0;
    const trialCount = statusMap["TRIAL"] || 0;
    const canceledCount = statusMap["CANCELED"] || 0;
    const expiredCount = statusMap["EXPIRED"] || 0;
    const pastDueCount = statusMap["PAST_DUE"] || 0;

    const conversionRate =
      endedTrials > 0 ? Math.round((convertedTrials / endedTrials) * 100) : 0;

    // Cancellations in the last 30 days, and the share of those subscribed at
    // the start of them who left.
    const { count: canceledLast30, rate: churnRate, undated: undatedSubscribers } = churn(
      movedAccounts,
      { count: steadyCount, undated: steadyUndated },
      thirtyDaysAgo,
      now,
    );

    // Add-on revenue change
    const addonRevenueThisMonth = addonRevenue._sum.amount || 0;
    const addonRevenuePrevMonth = addonRevenuePrev._sum.amount || 0;
    const addonRevenueChange = addonChange(addonRevenueThisMonth, addonRevenuePrevMonth);

    // Trials expiring soon (within 7 days) — resolved at fetch time by the
    // count query above (RA-1330). Kept as a named local for readability.

    // Build monthly revenue trend with subscription MRR estimate
    const revenueTrend = monthlyRevenueTrend && monthlyRevenueTrend.map((row) => ({
      month: row.month,
      addonRevenue: Number(row.addon_revenue) || 0,
      purchaseCount: Number(row.purchase_count) || 0,
      // MRR is an estimate - current MRR applied to each month
      estimatedMRR: totalMRR,
    }));

    const responseBody = {
      mrr: {
        total: totalMRR,
        monthly: recurring.monthly.revenue,
        yearly: recurring.yearly.revenue,
        formatted: `$${totalMRR.toLocaleString("en-AU", { minimumFractionDigits: 2 })}`,
      },
      /** Subscribed, with the first charge still to come. */
      committed: {
        count: waiting.length,
        monthly: committed.monthly.revenue + committed.yearly.revenue,
      },
      arr: {
        total: totalARR,
        formatted: `$${totalARR.toLocaleString("en-AU", { minimumFractionDigits: 2 })}`,
      },
      subscriptions: {
        active: activeCount,
        trial: trialCount,
        canceled: canceledCount,
        expired: expiredCount,
        pastDue: pastDueCount,
        total:
          activeCount +
          trialCount +
          canceledCount +
          expiredCount +
          pastDueCount,
        byPlan: {
          monthly: recurring.monthly.count,
          yearly: recurring.yearly.count,
          // Counted as active, but with no monthly or yearly price to add.
          other: recurring.other,
        },
      },
      metrics: {
        conversionRate,
        churnRate,
        trialsExpiringSoon,
        canceledLast30Days: canceledLast30,
        undatedSubscribers,
      },
      addonRevenue: {
        thisMonth: addonRevenueThisMonth,
        previousMonth: addonRevenuePrevMonth,
        // A number for a page opened before the words were added, in a string
        // for one opened just after.
        change: String(addonRevenueChange.percent),
        changeText: addonRevenueChange.text,
        purchaseCount: addonRevenue._count.id,
        formatted: `$${addonRevenueThisMonth.toLocaleString("en-AU", { minimumFractionDigits: 2 })}`,
      },
      creditUsage: {
        totalUsed: creditStats._sum.totalCreditsUsed || 0,
        totalRemaining: creditStats._sum.creditsRemaining || 0,
      },
      recentAddons: recentAddons.map((a) => ({
        addonName: a.addonName,
        amount: a.amount,
        currency: a.currency,
        purchasedAt: a.purchasedAt,
        userName: a.user.name || a.user.email,
      })),
      revenueTrend,
      totalUsers,
    };

    // RA-1320 — cache the computed response for 60s
    cachedResponse = {
      data: responseBody,
      expiresAt: Date.now() + CACHE_TTL_MS,
    };

    return NextResponse.json(responseBody, { headers: { "X-Cache": "MISS" } });
  } catch (error) {
    return fromException(request, error, { stage: "load" });
  }
}
