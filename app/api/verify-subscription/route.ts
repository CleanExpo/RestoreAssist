import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { stripe } from "@/lib/stripe";
import { prisma } from "@/lib/prisma";
import { withIdempotency } from "@/lib/idempotency";
import { fulfillLifetimeFromSession } from "@/lib/billing/fulfill-one-time";
import { apiError, fromException } from "@/lib/api-errors";
import { billingPeriod, planAsItWas } from "@/lib/billing/billing-period";
import { recordChange } from "@/lib/billing/subscription-history";
import { isLiveBaseSubscription, ownerAllows } from "@/lib/billing/live-base-subscription";
import { subscriptionStatusFromStripe } from "@/lib/billing/stripe-status";
import { maySubscriptionTakeAccount } from "@/lib/billing/subscription-takes-account";

export async function POST(request: NextRequest) {
  const session = await getServerSession(authOptions);

  if (!session?.user?.id) {
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  }
  const scopeUserId = session.user.id;

  // RA-6791: verify-subscription is the lifetime fulfillment path (the
  // Stripe webhook ignores mode!=='subscription'). It also grants the
  // signup bonus. A retried POST without idempotency would re-run those
  // writes — wrap it so an identical replay returns the cached response.
  return withIdempotency(request, scopeUserId, async (rawBody) => {
    try {
      let parsed: { sessionId?: string } = {};
      try {
        parsed = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid JSON body",
          status: 400,
        });
      }
      const { sessionId } = parsed;

      if (!sessionId) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Session ID is required",
          status: 400,
        });
      }

      try {
        // Retrieve the checkout session from Stripe
        const checkoutSession = await stripe.checkout.sessions.retrieve(
          sessionId as string,
          {
            expand: ["subscription"],
          },
        );

        // Verify this session belongs to the current user
        // Check both metadata userId and customer email
        const userId = checkoutSession.metadata?.userId;
        const customerEmail =
          checkoutSession.customer_email ||
          checkoutSession.customer_details?.email;

        // An explicit owner (metadata.userId, set by create-checkout-session)
        // decides alone: a billing-email match never overrides a different
        // named user. The email fallback applies only to a session naming none.
        const isValid = userId
          ? userId === session.user.id
          : Boolean(customerEmail && customerEmail === session.user.email);

        if (!isValid) {
          console.error("Session validation failed:", {
            metadataUserId: userId,
            sessionUserId: session.user.id,
            customerEmail: customerEmail,
            userEmail: session.user.email,
          });
          return apiError(request, {
            code: "FORBIDDEN",
            message: "Invalid session",
            status: 403,
          });
        }

        // A seat or other add-on subscription bills $11, not $99: it must never
        // activate the plan, even for its rightful owner.
        if (checkoutSession.metadata?.type === "addon_subscription") {
          return apiError(request, {
            code: "VALIDATION",
            message: "This purchase is an add-on, not a plan",
            status: 400,
          });
        }

        // Check if payment was successful. A completed subscription Checkout
        // with a trial (Founding Trial early upgrade, first charge on day 60)
        // is "no_payment_required"; the live-subscription check below still
        // decides whether it may activate the account. Unlike a paid session,
        // a no-payment session must name this user explicitly: a billing-email
        // match alone never transfers someone else's free trial onto this account.
        const trialCheckoutComplete =
          checkoutSession.metadata?.userId === session.user.id &&
          checkoutSession.mode === "subscription" &&
          checkoutSession.status === "complete" &&
          checkoutSession.payment_status === "no_payment_required";
        if (checkoutSession.payment_status !== "paid" && !trialCheckoutComplete) {
          return NextResponse.json(
            {
              error: "Payment not completed",
              payment_status: checkoutSession.payment_status,
            },
            { status: 400 },
          );
        }

        // One-time lifetime payment (no Stripe subscription). F4 — delegate to
        // the shared fulfillment helper so the browser verify path and the
        // webhook path apply the exact same idempotent write. This endpoint is
        // now a redundant self-heal, not the primary fulfillment path.
        if (
          checkoutSession.mode === "payment" &&
          checkoutSession.metadata?.type === "lifetime"
        ) {
          await fulfillLifetimeFromSession(checkoutSession);
          return NextResponse.json({
            success: true,
            subscription: {
              status: "ACTIVE",
              plan: "Lifetime",
              creditsRemaining: 999999,
            },
          });
        }

        // Get subscription details
        let subscriptionId = checkoutSession.subscription;
        if (typeof subscriptionId === "object" && subscriptionId) {
          subscriptionId = subscriptionId.id;
        }

        if (!subscriptionId) {
          return apiError(request, {
            code: "VALIDATION",
            message: "No subscription found",
            status: 400,
          });
        }

        // Retrieve full subscription details from Stripe
        const stripeSubscription = await stripe.subscriptions.retrieve(
          subscriptionId as string,
        );

        // RA-6972: a replayed old success-page session_id can point at a
        // subscription that has since been superseded or cancelled. Only a
        // live (active) subscription may (re)activate the account and reset the
        // usage window — reject anything else so an old session cannot
        // resurrect a cancelled/incomplete subscription or re-gift usage.
        // "trialing" is live too: a Founding Trial customer who subscribes early
        // starts trialing until day 60 (create-checkout-session trial_end), and
        // the webhook maps a trialing base plan to ACTIVE (lib/billing/stripe-status.ts).
        if (!isLiveBaseSubscription(stripeSubscription)) {
          return apiError(request, {
            code: "VALIDATION",
            message: "Subscription is not active",
            status: 400,
          });
        }

        // A session admitted by billing email names no owner; the subscription
        // it points at still may, and one naming another user is never adopted.
        if (!ownerAllows(stripeSubscription, session.user.id)) {
          return apiError(request, {
            code: "FORBIDDEN",
            message: "Invalid session",
            status: 403,
          });
        }

        // Determine subscription plan from price
        let subscriptionPlan = "Monthly Plan"; // Default
        if (stripeSubscription.items.data[0]?.price) {
          const price = stripeSubscription.items.data[0].price;
          if (price.recurring?.interval === "year") {
            subscriptionPlan = "Yearly Plan";
          } else {
            subscriptionPlan = "Monthly Plan";
          }
        }

        // Calculate monthly reset date (first day of next month)
        const now = new Date();
        const nextReset = new Date(now);
        nextReset.setMonth(nextReset.getMonth() + 1);
        nextReset.setDate(1);
        nextReset.setHours(0, 0, 0, 0);

        // RA-6962 (review): reset the monthly usage window ONLY on a genuinely
        // DIFFERENT subscription id — never on a status flip. A CANCELED local
        // status (post cancel_at_period_end) on the SAME still-active Stripe
        // subscription must not zero monthlyReportsUsed and re-gift the monthly
        // allowance. Rollover for a real renewal is handled by
        // lib/report-limits.ts (guarded by monthlyResetDate), not here.
        const userBefore = await prisma.user.findUnique({
          where: { id: session.user.id },
          select: {
            subscriptionId: true,
            subscriptionStatus: true,
            subscriptionEndsAt: true,
          },
        });

        const incomingSubscriptionId = subscriptionId as string;
        const storedSubscriptionId = userBefore?.subscriptionId ?? null;

        // RA-6972 / RA-8431: never regress subscriptionId to an older
        // subscription. Replaying an old paid session for a since-changed
        // subscription must not overwrite the current subscriptionId nor
        // re-open the monthly usage window. The one owner decides (the session's
        // subscription is running: the live-base gate above). A failed read of
        // the stored subscription fails closed, so an old-but-still-active
        // subscription cannot be resurrected during a Stripe outage.
        let decision: Awaited<ReturnType<typeof maySubscriptionTakeAccount>>;
        try {
          decision = await maySubscriptionTakeAccount(
            {
              subscriptionId: storedSubscriptionId,
              subscriptionStatus: userBefore?.subscriptionStatus ?? null,
            },
            stripeSubscription,
            true,
            (id) => stripe.subscriptions.retrieve(id),
          );
        } catch (storedLookupError: unknown) {
          return apiError(request, {
            code: "INTERNAL",
            message: "Failed to verify subscription",
            status: 500,
            err: storedLookupError,
            stage: "verify-subscription:stored-lookup",
          });
        }
        if (!decision.take) {
          return apiError(request, {
            code: "CONFLICT",
            message: "Subscription is no longer current",
            status: 409,
          });
        }

        const isNewSubscription =
          storedSubscriptionId !== incomingSubscriptionId;

        // Prepare update data. The signup bonus is granted exactly once by the
        // checkout.session.completed webhook (atomic, guarded on
        // signupBonusApplied) — this browser path no longer grants it.
        const updateData: any = {
          // RA-8431: the owner's reading; the live-base gate above makes it ACTIVE.
          subscriptionStatus: subscriptionStatusFromStripe(stripeSubscription),
          subscriptionPlan: subscriptionPlan,
          stripeCustomerId: checkoutSession.customer as string,
          subscriptionId: subscriptionId as string,
          ...billingPeriod(stripeSubscription),
          // Don't set creditsRemaining for active subscriptions - they use monthly limits
        };

        if (isNewSubscription) {
          updateData.monthlyReportsUsed = 0;
          updateData.monthlyResetDate = nextReset;
        }

        // Update user subscription in database, unless a webhook has changed it
        // since it was read: that is newer, and the answer is then what it says.
        if (userBefore) {
          const accountId = session.user.id;
          const replaced = decision.held;
          await prisma.$transaction(async (tx) => {
            const { count } = await tx.user.updateMany({
              where: { id: accountId, ...planAsItWas(userBefore) },
              data: updateData,
            });
            if (count === 0) return;
            const from = userBefore.subscriptionStatus;
            const sameSubscription = !isNewSubscription;
            if (from === "ACTIVE" && sameSubscription) return;
            await recordChange(tx, {
              userId: accountId,
              from,
              to: "ACTIVE",
              subscription: stripeSubscription,
              sameSubscription,
              replaced,
            });
          });
        }
        const updatedUser = await prisma.user.findUniqueOrThrow({
          where: { id: session.user.id },
          select: { subscriptionStatus: true, subscriptionPlan: true, creditsRemaining: true },
        });

        return NextResponse.json({
          success: true,
          subscription: {
            status: updatedUser.subscriptionStatus,
            plan: updatedUser.subscriptionPlan,
            creditsRemaining: updatedUser.creditsRemaining,
          },
        });
      } catch (stripeError: any) {
        // RA-786: do not leak stripeError.message to clients — apiError keeps
        // the raw error server-side (reportError) and never in the body.
        return apiError(request, {
          code: "INTERNAL",
          message: "Failed to verify subscription",
          status: 500,
          err: stripeError,
          stage: "verify-subscription:stripe",
        });
      }
    } catch (error) {
      return fromException(request, error, {
        stage: "verify-subscription:post",
      });
    }
  });
}
