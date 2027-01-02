import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { stripe } from "@/lib/stripe";
import { prisma } from "@/lib/prisma";
import { withIdempotency } from "@/lib/idempotency";
import { fulfillLifetimeFromSession } from "@/lib/billing/fulfill-one-time";
import { apiError, fromException } from "@/lib/api-errors";
import {
  AccountChanged,
  PLAN_BEFORE,
  billingPeriod,
  planAsItWas,
  untilAccountHolds,
} from "@/lib/billing/billing-period";
import { isForAccount, isLiveBaseSubscription, planNameOf } from "@/lib/billing/live-base-subscription";
import { hasLifetime } from "@/lib/billing/lifetime";
import { allowanceFor } from "@/lib/billing/monthly-reset";
import { mustBeAsRead } from "@/lib/billing/account-as-read";
import { readSubscription } from "@/lib/billing/customer-subscriptions";
import { recordChange } from "@/lib/billing/subscription-history";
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
      let parsed: { sessionId?: unknown } | null = {};
      try {
        parsed = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid JSON body",
          status: 400,
        });
      }
      const sessionId = parsed?.sessionId;

      if (typeof sessionId !== "string" || !sessionId) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Session ID is required",
          status: 400,
        });
      }

      try {
        // Retrieve the checkout session from Stripe
        const checkoutSession = await stripe.checkout.sessions.retrieve(
          sessionId,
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
          // A session that names nobody is applied to nobody, so it is not
          // reported as done.
          const fulfilled = await fulfillLifetimeFromSession(checkoutSession);
          if (!fulfilled.applied && !fulfilled.deduped) {
            return apiError(request, {
              code: "VALIDATION",
              message: "This payment could not be matched to your account. Contact support.",
              status: 400,
            });
          }
          return NextResponse.json({
            success: true,
            subscription: {
              status: "ACTIVE",
              plan: "Lifetime",
              creditsRemaining: 999999,
            },
          });
        }

        const subscriptionId =
          typeof checkoutSession.subscription === "string"
            ? checkoutSession.subscription
            : checkoutSession.subscription?.id;

        if (!subscriptionId) {
          return apiError(request, {
            code: "VALIDATION",
            message: "No subscription found",
            status: 400,
          });
        }
        const sessionCustomer =
          typeof checkoutSession.customer === "string"
            ? checkoutSession.customer
            : (checkoutSession.customer?.id ?? null);

        // The account is read before Stripe is asked, and written only as it was
        // read. When it has changed since, all of this runs again.
        return await untilAccountHolds(async () => {
          const account = await prisma.user.findUnique({
            where: { id: session.user.id },
            select: {
              stripeCustomerId: true,
              lifetimeAccess: true,
              subscriptionPlan: true,
              creditsRemaining: true,
              ...PLAN_BEFORE,
            },
          });
          if (!account) {
            return apiError(request, {
              code: "NOT_FOUND",
              message: "User not found",
              status: 404,
            });
          }
          // Lifetime access is never traded for a monthly plan.
          if (hasLifetime(account)) {
            return NextResponse.json({
              success: true,
              subscription: { status: "ACTIVE", plan: "Lifetime", creditsRemaining: 999999 },
            });
          }

          const stripeSubscription = await readSubscription(subscriptionId);

          // RA-6972: a replayed old success-page session_id can point at a
          // subscription that has since been superseded or cancelled. Only a
          // live one may (re)activate the account and reset the usage window.
          // "trialing" is live too for the base plan (Founding Trial).
          if (!isLiveBaseSubscription(stripeSubscription)) {
            // It may have been taken up again while Stripe was answering.
            await mustBeAsRead(session.user.id, account);
            return apiError(request, {
              code: "VALIDATION",
              message: "Subscription is not active",
              status: 400,
            });
          }

          // A session admitted by billing email names no owner; the subscription
          // it points at still may, and is billed to a customer that may be
          // somebody else's. Neither is ever adopted.
          const billedTo =
            typeof stripeSubscription.customer === "string"
              ? stripeSubscription.customer
              : stripeSubscription.customer?.id;
          const sameCustomer = !billedTo || !sessionCustomer || billedTo === sessionCustomer;
          // The session naming this user is as good as the subscription doing so.
          const named = {
            customer: stripeSubscription.customer,
            metadata: { ...(userId ? { userId } : {}), ...stripeSubscription.metadata },
          };
          if (!sameCustomer || !isForAccount(named, { id: session.user.id, stripeCustomerId: account.stripeCustomerId })) {
            return apiError(request, {
              code: "FORBIDDEN",
              message: "Invalid session",
              status: 403,
            });
          }

          // RA-6972 / RA-8431: never regress subscriptionId to an older
          // subscription. Replaying an old paid session must not overwrite the
          // current one nor re-open the monthly usage window. The one owner
          // decides. A failed read of the stored subscription fails closed.
          const decision = await maySubscriptionTakeAccount(
            {
              subscriptionId: account.subscriptionId,
              subscriptionStatus: account.subscriptionStatus,
            },
            stripeSubscription,
            true,
            readSubscription,
          );
          if (!decision.take) {
            await mustBeAsRead(session.user.id, account);
            return apiError(request, {
              code: "CONFLICT",
              message: "Subscription is no longer current",
              status: 409,
            });
          }

          const planName = planNameOf(stripeSubscription);
          const sameSubscription = account.subscriptionId === subscriptionId;
          // RA-8431: the owner's reading; the live-base gate above makes it ACTIVE.
          const status = subscriptionStatusFromStripe(stripeSubscription);
          // The beginning goes on record with the write that makes it: the
          // webhook then finds the account already running.
          await prisma.$transaction(async (tx) => {
            const { count } = await tx.user.updateMany({
              where: { id: session.user.id, ...planAsItWas(account) },
              data: {
                subscriptionStatus: status ?? undefined,
                subscriptionPlan: planName,
                stripeCustomerId: sessionCustomer ?? undefined,
                subscriptionId,
                ...billingPeriod(stripeSubscription, account.subscriptionId),
                // The signup bonus is granted once, by the
                // checkout.session.completed webhook.
                ...allowanceFor(subscriptionId, account.subscriptionId),
              },
            });
            if (count === 0) throw new AccountChanged(session.user.id);
            const from = account.subscriptionStatus;
            if (from === "ACTIVE" && sameSubscription) return;
            await recordChange(tx, {
              userId: session.user.id,
              from,
              to: "ACTIVE",
              subscription: stripeSubscription,
              sameSubscription,
              replaced: decision.held,
            });
          });

          return NextResponse.json({
            success: true,
            subscription: {
              status: "ACTIVE",
              plan: planName,
              creditsRemaining: account.creditsRemaining,
            },
          });
        });
      } catch (stripeError: unknown) {
        if (stripeError instanceof AccountChanged) {
          return apiError(request, {
            code: "CONFLICT",
            message: "Your subscription is being updated. Try again in a moment.",
            status: 409,
          });
        }
        const code = (stripeError as { code?: string } | null)?.code;
        // P2025: the account was deleted after they signed in.
        if (code === "P2025") {
          return apiError(request, { code: "NOT_FOUND", message: "User not found", status: 404 });
        }
        if (code === "resource_missing") {
          return apiError(request, {
            code: "NOT_FOUND",
            message: "This purchase could not be found",
            status: 404,
          });
        }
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
