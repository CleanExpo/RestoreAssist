import { NextRequest, NextResponse } from "next/server";
import { getApiSession } from "@/lib/auth/get-api-session";
import { stripe } from "@/lib/stripe";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import { syncRecurringAddonsFromStripe } from "@/lib/billing/fulfill-recurring-addon";
import { resolveLocalSubscriptionPlanDisplay } from "@/lib/pricing";
import { isAddonSubscription, isForAccount, planItem } from "@/lib/billing/live-base-subscription";
import { subscriptionStatusFromStripe } from "@/lib/billing/stripe-status";
import {
  AccountChanged,
  PLAN_BEFORE,
  billingPeriod,
  planAsItWas,
  untilAccountHolds,
} from "@/lib/billing/billing-period";
import { recordChange } from "@/lib/billing/subscription-history";

const inSeconds = (date: Date | null | undefined) =>
  date ? Math.floor(date.getTime() / 1000) : null;

const NOT_ITS_PLAN = new Error("the stored subscription is not this account's plan");

export async function GET(request: NextRequest) {
  try {
    const session = await getApiSession(request);

    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    const userId = session.user.id;
    const { searchParams } = new URL(request.url);
    const forceRefresh = searchParams.get("refresh") === "true";

    const readUser = () => prisma.user.findUnique({
      where: { id: userId },
      select: {
        ...PLAN_BEFORE,
        subscriptionPlan: true,
        stripeCustomerId: true,
        trialEndsAt: true,
        creditsRemaining: true,
        totalCreditsUsed: true,
        lastBillingDate: true,
        nextBillingDate: true,
      },
    });
    let user = await readUser();

    if (!user) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "User not found",
        status: 404,
      });
    }

    // On explicit refresh, reconcile recurring add-on FeatureEntitlements from
    // Stripe (heals missed webhooks / local checkout without stripe listen).
    // `refreshed` tells the page whether that worked.
    let addonSync: { examined: number; granted: number } | null = null;
    let refreshed = true;
    if (forceRefresh && user.stripeCustomerId) {
      try {
        addonSync = await syncRecurringAddonsFromStripe(user.stripeCustomerId);
      } catch (syncErr) {
        refreshed = false;
        console.error(
          "[subscription] recurring add-on sync failed (non-fatal):",
          syncErr instanceof Error ? syncErr.message : syncErr,
        );
      }
    }

    // If user has a Stripe subscription, get details from Stripe. When the
    // account changes while Stripe is being asked, what Stripe said may be old:
    // ask again, and if it never holds still go by the account.
    let notItsPlan = false;
    const fromStripe = async () => {
      const before = await readUser();
      if (!before?.subscriptionId || !before.stripeCustomerId) return null;
      const subscription = await stripe.subscriptions.retrieve(before.subscriptionId);
      // A stored subscription that is somebody else's, or an add-on, is never
      // synced onto this account nor shown as its plan.
      const item = planItem(subscription);
      if (
        isAddonSubscription(subscription) ||
        !item ||
        !isForAccount(subscription, { id: userId, stripeCustomerId: before.stripeCustomerId })
      ) {
        throw NOT_ITS_PLAN;
      }
      const price = await stripe.prices.retrieve(item.price.id);
      // RA-6968/6967: when Stripe omits a date, the stored one stays.
      const period = billingPeriod(subscription, before.subscriptionId);

      // RA-8431: one owner translates Stripe status. A trialing BASE plan is
      // ACTIVE (Founding Trial early upgrade); unpaid, incomplete and paused
      // are EXPIRED (owner ruling 05/12/2026), the same as the webhook.
      const mapped = subscriptionStatusFromStripe(subscription);

      // A beginning or an end found here goes on record too, with the write
      // that makes it.
      await prisma.$transaction(async (tx) => {
        const { count } = await tx.user.updateMany({
          where: { id: userId, ...planAsItWas(before) },
          data: {
            ...period,
            subscriptionStatus: mapped ?? undefined,
            // Credits are only ever given here. Reports count them down
            // meanwhile, so a plan that isn't running leaves them alone.
            creditsRemaining: mapped === "ACTIVE" ? 999999 : undefined,
          },
        });
        if (count === 0) throw new AccountChanged(userId);
        if (!mapped || mapped === before.subscriptionStatus) return;
        await recordChange(tx, {
          userId,
          from: before.subscriptionStatus,
          to: mapped,
          subscription,
          sameSubscription: true,
        });
      });

      return {
        id: subscription.id,
        status: subscription.status,
        currentPeriodStart: inSeconds(period.lastBillingDate ?? before.lastBillingDate),
        currentPeriodEnd: inSeconds(period.subscriptionEndsAt ?? before.subscriptionEndsAt),
        cancelAtPeriodEnd: subscription.cancel_at_period_end,
        plan: {
          name: price.nickname || before.subscriptionPlan || "Subscription",
          // Null when Stripe has no single price for it: unknown, not free.
          amount: price.unit_amount,
          currency: price.currency,
          interval: price.recurring?.interval || "month",
        },
      };
    };

    try {
      const subscription = await untilAccountHolds(fromStripe);
      if (subscription) {
        return NextResponse.json({
          subscription,
          ...(addonSync ? { addonSync } : {}),
          ...(forceRefresh ? { refreshed } : {}),
        });
      }
    } catch (stripeError) {
      notItsPlan = stripeError === NOT_ITS_PLAN;
      if (!notItsPlan) refreshed = false;
      console.error(
        "Error fetching Stripe subscription:",
        stripeError instanceof Error ? stripeError.message : stripeError,
      );
    }
    // Fall back to the account, as it is now: it may have changed meanwhile.
    user = await readUser();

    if (!user) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "User not found",
        status: 404,
      });
    }

    // Return database subscription data (manual upgrades / offline grants).
    // Amount comes from PRICING_CONFIG so the Subscription page shows $99 AUD
    // for "Monthly Plan" — never a silent $0 that looks like free.
    const localPlan = resolveLocalSubscriptionPlanDisplay(user.subscriptionPlan);
    return NextResponse.json({
      subscription:
        !notItsPlan && user.subscriptionStatus != null && user.subscriptionStatus !== "TRIAL"
          ? {
              id: user.subscriptionId,
              status: user.subscriptionStatus.toLowerCase(),
              currentPeriodStart: inSeconds(user.lastBillingDate),
              currentPeriodEnd: inSeconds(user.nextBillingDate),
              // RA-8430: CANCELED means the plan has already ended; a
              // scheduled cancel stays ACTIVE. With no stored flag, the
              // database fallback cannot know about a scheduled cancel.
              cancelAtPeriodEnd: false,
              plan: {
                name: localPlan.name,
                amount: localPlan.amountCents,
                currency: localPlan.currency,
                interval: localPlan.interval,
              },
            }
          : null,
      ...(addonSync ? { addonSync } : {}),
      ...(forceRefresh ? { refreshed } : {}),
    });
  } catch (error) {
    return fromException(request, error, { stage: "subscription" });
  }
}
