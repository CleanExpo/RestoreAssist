/**
 * RA-1357 — Business observability metrics.
 *
 * Returns the core KPIs the team can't operate without:
 *   - MRR (active subscriptions × monthly-equivalent price)
 *   - Trial → paid conversion (this month)
 *   - Churn (this month, ACTIVE → CANCELED/EXPIRED)
 *   - Failed charges (last 30 days, Stripe webhook events)
 *   - New trials (this month)
 *   - Paying customer count
 *   - RA-7419: trials started, activated (first report saved) and paid,
 *     over the last 30 days
 *
 * Platform-staff only. These are RestoreAssist's own revenue figures,
 * not a tenant's. `role: "ADMIN"` is every self-registered owner;
 * `PLATFORM_SUPPORT_USER_IDS` is the staff allowlist (RA-7592).
 *
 * Prices are read from user.subscriptionPlan (matches the Stripe plan
 * name set by the webhook), the same way the billing panel reads them
 * (lib/analytics/billing-figures.ts). Someone still in free days pays nothing yet.
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import { notYetCharged, perhapsFree, recurringRevenue } from "@/lib/analytics/billing-figures";
import { changesIn, firstPaidAt, HISTORY_ENTRIES } from "@/lib/billing/subscription-history";
import {
  verifyAdminFromDb,
  verifyPlatformSupportOperator,
} from "@/lib/admin-auth";

export async function GET(request: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  }
  const auth = await verifyAdminFromDb(session);
  if (auth.response) return auth.response;
  const operator = await verifyPlatformSupportOperator(auth);
  if (operator.response) return operator.response;

  try {
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

    // 1. MRR. One aggregation instead of a full table scan, less those whose
    // first charge is still to come. Lifetime access is bought once.
    const [planGroups, perhapsWaiting] = await Promise.all([
      prisma.user.groupBy({
        by: ["subscriptionPlan"],
        where: { subscriptionStatus: "ACTIVE", lifetimeAccess: false },
        _count: { id: true },
      }),
      prisma.user.findMany({
        where: perhapsFree(now),
        select: {
          subscriptionPlan: true,
          trialEndsAt: true,
          subscriptionEndsAt: true,
          subscriptionEvents: HISTORY_ENTRIES,
        },
        take: 10_000,
      }),
    ]);
    const waiting = perhapsWaiting.filter((account) => notYetCharged(account, now));
    const recurring = recurringRevenue([
      ...planGroups.map((group) => ({ name: group.subscriptionPlan, count: group._count.id })),
      ...waiting.map((account) => ({ name: account.subscriptionPlan, count: -1 })),
    ]);
    const mrr = recurring.monthly.revenue + recurring.yearly.revenue;
    // No monthly or yearly price to add: shown so a name the prices don't know is seen.
    const planUnmatched = recurring.other;
    const payingCustomers = recurring.monthly.count + recurring.yearly.count + recurring.other;

    // RA-6794. Blocked-customer summary — one extra groupBy on the same
    // subscriptionStatus column (no new heavy query). Surfaces how many
    // customers are currently in a non-paying state for ops follow-up.
    const blockedGroups = await prisma.user.groupBy({
      by: ["subscriptionStatus"],
      where: { subscriptionStatus: { in: ["PAST_DUE", "EXPIRED", "CANCELED"] } },
      _count: { id: true },
    });
    const blockedCustomers = { pastDue: 0, expired: 0, canceled: 0 };
    for (const group of blockedGroups) {
      const count = group._count.id;
      switch (group.subscriptionStatus) {
        case "PAST_DUE":
          blockedCustomers.pastDue = count;
          break;
        case "EXPIRED":
          blockedCustomers.expired = count;
          break;
        case "CANCELED":
          blockedCustomers.canceled = count;
          break;
      }
    }

    // 2–4. Independent counts — run in parallel
    const [newTrialsThisMonth, convertedThisMonth, churnedThisMonth] =
      await Promise.all([
        prisma.user.count({
          where: { subscriptionStatus: "TRIAL", createdAt: { gte: monthStart } },
        }),
        prisma.user.count({
          where: {
            subscriptionStatus: "ACTIVE",
            trialEndsAt: { gte: monthStart, lte: now },
          },
        }),
        prisma.user.count({
          where: {
            subscriptionStatus: { in: ["CANCELED", "EXPIRED"] },
            subscriptionEndsAt: { gte: monthStart, lte: now },
          },
        }),
      ]);

    // 5–6. Stripe webhook counts — independent, parallel, each may not exist
    const [failedCharges30d, subscriptionsDeleted30d] = await Promise.all([
      prisma.stripeWebhookEvent
        .count({
          where: {
            eventType: "invoice.payment_failed",
            createdAt: { gte: thirtyDaysAgo },
          },
        })
        .catch(() => -1),
      prisma.stripeWebhookEvent
        .count({
          where: {
            eventType: "customer.subscription.deleted",
            createdAt: { gte: thirtyDaysAgo },
          },
        })
        .catch(() => -1),
    ]);

    // RA-7419. The founder's four numbers, over one 30-day window, using the
    // definitions in RESTOREASSIST_FIRST_REVENUE_DIRECTIVE.md:
    //   trial started = an account created in the window that was given a
    //                   trial (invited team members get no trial);
    //   activated     = first report saved (the first_report_saved event);
    //   paid          = the first charge of a subscription: when it began, or
    //                   when the free days it began in ended.
    const [trialsStarted, activatedUsers, subscribers] = await Promise.all([
      prisma.user.count({
        where: { createdAt: { gte: thirtyDaysAgo }, trialEndsAt: { not: null } },
      }),
      prisma.activationEvent.groupBy({
        by: ["userId"],
        where: {
          eventName: "first_report_saved",
          createdAt: { gte: thirtyDaysAgo },
        },
      }),
      // Free days run up to 90 days before a first charge.
      prisma.user.findMany({
        where: {
          subscriptionEvents: {
            some: { ...HISTORY_ENTRIES.where, createdAt: { gte: new Date(thirtyDaysAgo.getTime() - 100 * 86_400_000) } },
          },
        },
        select: { subscriptionEvents: HISTORY_ENTRIES },
        take: 10_000,
      }),
    ]);

    const activatedCount = activatedUsers.length;
    const paid = subscribers.filter(({ subscriptionEvents }) =>
      firstPaidAt(changesIn(subscriptionEvents)).some((at) => at >= thirtyDaysAgo && at <= now),
    ).length;
    const firstWinRate30d =
      trialsStarted > 0
        ? Math.round((activatedCount / trialsStarted) * 1000) / 10
        : null;

    return NextResponse.json({
      generatedAt: now.toISOString(),
      currency: "AUD",
      mrr: Math.round(mrr * 100) / 100,
      payingCustomers,
      planUnmatched,
      newTrialsThisMonth,
      convertedThisMonth,
      churnedThisMonth,
      failedCharges30d,
      subscriptionsDeleted30d,
      blockedCustomers,
      last30Days: {
        since: thirtyDaysAgo.toISOString(),
        trialsStarted,
        activated: activatedCount,
        paid,
        firstWinRate30d,
      },
    });
  } catch (err) {
    return fromException(request, err, { stage: "load" });
  }
}
