import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { getApiSession } from "@/lib/auth/get-api-session";
import { stripe } from "@/lib/stripe";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import { syncRecurringAddonsFromStripe } from "@/lib/billing/fulfill-recurring-addon";
import { resolveLocalSubscriptionPlanDisplay } from "@/lib/pricing";
import { ownerAllows } from "@/lib/billing/live-base-subscription";
import { subscriptionStatusFromStripe } from "@/lib/billing/stripe-status";
import { billingPeriod, planAsItWas } from "@/lib/billing/billing-period";
import { recordChange } from "@/lib/billing/subscription-history";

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
        subscriptionStatus: true,
        subscriptionPlan: true,
        subscriptionId: true,
        stripeCustomerId: true,
        trialEndsAt: true,
        subscriptionEndsAt: true,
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
    let addonSync: { examined: number; granted: number } | null = null;
    if (forceRefresh && user.stripeCustomerId) {
      try {
        addonSync = await syncRecurringAddonsFromStripe(user.stripeCustomerId);
      } catch (syncErr) {
        console.error(
          "[subscription] recurring add-on sync failed (non-fatal):",
          syncErr instanceof Error ? syncErr.message : syncErr,
        );
      }
    }

    // If user has a Stripe subscription, get details from Stripe. When the
    // account changes while Stripe is being asked, what Stripe said may be old:
    // ask once more, and after that go by the account.
    for (let tries = 0; tries < 2 && user?.subscriptionId && user.stripeCustomerId; tries += 1) {
      const before = user;
      try {
        const subscription = await stripe.subscriptions.retrieve(
          user.subscriptionId,
        );
        // A stored subscription naming another user is never synced onto this
        // one; fall back to the local record below. Nor is one that isn't a plan.
        if (!ownerAllows(subscription, userId)) {
          throw new Error("stored subscription names another user");
        }
        if (subscription.metadata?.type) {
          throw new Error("stored subscription is not a plan");
        }
        const price = await stripe.prices.retrieve(
          subscription.items.data[0].price.id,
        );

        // RA-6968/6967: the billing period lives on the SubscriptionItem. When
        // Stripe omits a value, the stored date stays.
        const item = subscription.items.data[0];
        const period = billingPeriod(subscription);

        // RA-8431: one owner translates Stripe status. A trialing BASE plan is
        // ACTIVE (Founding Trial early upgrade); unpaid, incomplete and paused
        // are EXPIRED (owner ruling 05/12/2026), the same as the webhook.
        const mapped = subscriptionStatusFromStripe(subscription);
        const live = mapped === "ACTIVE";
        const updateData: Prisma.UserUpdateInput = {
          ...period,
          subscriptionStatus: mapped ?? undefined,
          creditsRemaining: live ? 999999 : before.creditsRemaining,
        };

        // Update database with latest subscription data, unless a webhook has
        // changed the account since it was read: that is newer. A beginning or
        // an end found here goes on record too, with the write that makes it.
        const written = await prisma.$transaction(async (tx) => {
          const { count } = await tx.user.updateMany({
            where: { id: userId, ...planAsItWas(before) },
            data: updateData,
          });
          if (count === 0) return false;
          if (mapped && mapped !== before.subscriptionStatus) {
            await recordChange(tx, {
              userId,
              from: before.subscriptionStatus,
              to: mapped,
              subscription,
              sameSubscription: true,
            });
          }
          return true;
        });
        if (!written) {
          user = await readUser();
          continue;
        }

        return NextResponse.json({
          subscription: {
            id: subscription.id,
            status: subscription.status,
            currentPeriodStart: item?.current_period_start ?? null,
            currentPeriodEnd: item?.current_period_end ?? null,
            cancelAtPeriodEnd: subscription.cancel_at_period_end,
            plan: {
              name: price.nickname || before.subscriptionPlan || "Subscription",
              amount: price.unit_amount || 0,
              currency: price.currency,
              interval: price.recurring?.interval || "month",
            },
          },
          ...(addonSync ? { addonSync } : {}),
        });
      } catch (stripeError) {
        console.error("Error fetching Stripe subscription:", stripeError);
        // Fall back to database data
        break;
      }
    }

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
        user.subscriptionStatus != null && user.subscriptionStatus !== "TRIAL"
          ? {
              id: user.subscriptionId,
              status: user.subscriptionStatus.toLowerCase(),
              currentPeriodStart: user.lastBillingDate
                ? Math.floor(new Date(user.lastBillingDate).getTime() / 1000)
                : null,
              currentPeriodEnd: user.nextBillingDate
                ? Math.floor(new Date(user.nextBillingDate).getTime() / 1000)
                : null,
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
    });
  } catch (error) {
    return fromException(request, error, { stage: "subscription" });
  }
}
