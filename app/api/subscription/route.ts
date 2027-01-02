import { NextRequest, NextResponse } from "next/server";
import { getApiSession } from "@/lib/auth/get-api-session";
import { stripe } from "@/lib/stripe";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import { syncRecurringAddonsFromStripe } from "@/lib/billing/fulfill-recurring-addon";
import { resolveLocalSubscriptionPlanDisplay } from "@/lib/pricing";
import { mustBeAsRead } from "@/lib/billing/account-as-read";
import { isStillBilled, mayChangePlan, planToChange, readSubscription } from "@/lib/billing/customer-subscriptions";
import { findPlan } from "@/lib/billing/find-plan";
import { hasLifetime } from "@/lib/billing/lifetime";
import { isAddonSubscription, isForAccount, planItem, planNameFromStripe } from "@/lib/billing/live-base-subscription";
import { subscriptionStatusFromStripe } from "@/lib/billing/stripe-status";
import {
  AccountChanged,
  PLAN_BEFORE,
  billingPeriod,
  isOver,
  planAsItWas,
  stopsOn,
  untilAccountHolds,
} from "@/lib/billing/billing-period";
import { recordChange } from "@/lib/billing/subscription-history";

const inSeconds = (date: Date | null | undefined) =>
  date ? Math.floor(date.getTime() / 1000) : null;

/** A period that ends before it starts is made of two: only its end is known. */
const periodInSeconds = (from: Date | null | undefined, to: Date | null | undefined) => {
  const start = inSeconds(from);
  const end = inSeconds(to);
  return {
    currentPeriodStart: start !== null && end !== null && start >= end ? null : start,
    currentPeriodEnd: end,
  };
};

/**
 * Whether an account that has lifetime access is still charged for a plan it
 * had before, and which. `id` is null when it isn't. Null when Stripe can't say.
 */
async function otherPlanCharged(
  userId: string,
  account: { subscriptionId: string | null; stripeCustomerId: string | null },
): Promise<{ id: string | null } | null> {
  const customerId = account.stripeCustomerId;
  if (!customerId) return { id: null };
  try {
    const { plan } = await planToChange({ id: userId, subscriptionId: account.subscriptionId }, customerId);
    return { id: plan && isStillBilled(plan) && mayChangePlan(plan, userId, customerId) ? plan.id : null };
  } catch (error) {
    console.error("[subscription] looking for another plan failed:", error instanceof Error ? error.message : error);
    return null;
  }
}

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
        lifetimeAccess: true,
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

    // On explicit refresh, look the plan up with Stripe, where the account has
    // none on file or an old one, and reconcile recurring add-on
    // FeatureEntitlements (heals missed webhooks / local checkout without
    // stripe listen). `refreshed` tells the page whether that worked.
    let addonSync: { examined: number; granted: number } | null = null;
    let refreshed = true;
    if (forceRefresh) {
      try {
        await findPlan(userId);
      } catch (findErr) {
        refreshed = false;
        console.error(
          "[subscription] looking the plan up failed (non-fatal):",
          findErr instanceof Error ? findErr.message : findErr,
        );
      }
      user = (await readUser()) ?? user;
    }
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
    let notItsPlan: string | null = null;
    let asked: string | null = null;
    let stripeFailed = false;
    const fromStripe = async () => {
      const before = await readUser();
      // An account bought for life follows no subscription it may still have.
      if (!before?.subscriptionId || !before.stripeCustomerId || hasLifetime(before)) return null;
      asked = before.subscriptionId;
      const subscription = await readSubscription(asked);
      // A stored subscription that is somebody else's, or an add-on, is never
      // synced onto this account nor shown as its plan.
      const item = planItem(subscription);
      if (
        isAddonSubscription(subscription) ||
        !item ||
        !isForAccount(subscription, { id: userId, stripeCustomerId: before.stripeCustomerId })
      ) {
        // Its plan may have been put on file while Stripe was answering.
        await mustBeAsRead(userId, before);
        throw NOT_ITS_PLAN;
      }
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
            // It can have changed on the same subscription, and the month's
            // allowance goes by it.
            subscriptionPlan: planNameFromStripe(subscription) ?? undefined,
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

      // What was read is saved by now: the price is only for the page, and the
      // subscription carries its own.
      const price = await stripe.prices.retrieve(item.price.id).catch((priceErr: unknown) => {
        console.error(
          "[subscription] reading the price failed (non-fatal):",
          priceErr instanceof Error ? priceErr.message : priceErr,
        );
        return item.price;
      });
      const stops = isOver(subscription) ? null : stopsOn(subscription);
      return {
        id: subscription.id,
        status: subscription.status,
        ...periodInSeconds(
          period.lastBillingDate ?? before.lastBillingDate,
          period.subscriptionEndsAt ?? before.subscriptionEndsAt,
        ),
        // Told to stop, at the end of the period or on a day of its own.
        cancelAtPeriodEnd: stops !== null,
        endsAt: inSeconds(stops),
        plan: {
          name: price.nickname || planNameFromStripe(subscription) || before.subscriptionPlan || "Subscription",
          // Null when Stripe has no single price for it: unknown, not free.
          amount: price.unit_amount ?? null,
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
      if (stripeError === NOT_ITS_PLAN) {
        notItsPlan = asked;
      } else {
        refreshed = false;
        stripeFailed = true;
      }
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
    // for "Monthly Plan" — never a silent $0 that looks like free. What someone
    // billed by Stripe pays is Stripe's to say: when it can't, it isn't known.
    // Lifetime access stands whatever became of a plan held before it.
    const lifetime = hasLifetime(user);
    const status = lifetime ? "ACTIVE" : user.subscriptionStatus;
    const localPlan = resolveLocalSubscriptionPlanDisplay(lifetime ? "Lifetime" : user.subscriptionPlan);
    const alsoCharged = lifetime ? await otherPlanCharged(userId, user) : null;
    return NextResponse.json({
      subscription:
        (notItsPlan === null || notItsPlan !== user.subscriptionId) && status != null && status !== "TRIAL"
          ? {
              id: user.subscriptionId,
              status: status.toLowerCase(),
              ...(lifetime
                ? { currentPeriodStart: null, currentPeriodEnd: null }
                : periodInSeconds(
                    user.lastBillingDate,
                    status === "CANCELED"
                      ? user.subscriptionEndsAt
                      : (user.nextBillingDate ?? user.subscriptionEndsAt),
                  )),
              // RA-8430: CANCELED means the plan has already ended; a
              // scheduled cancel stays ACTIVE, and only Stripe knows of it.
              // When it can't be asked that is unknown (null), not "no".
              cancelAtPeriodEnd: stripeFailed && status !== "CANCELED" ? null : false,
              endsAt: null,
              ...(lifetime ? { alsoCharged } : {}),
              plan: {
                name: localPlan.name,
                amount: stripeFailed ? null : localPlan.amountCents,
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
