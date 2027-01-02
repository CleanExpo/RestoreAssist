import { refuseNonOwner } from "@/lib/billing/require-billing-owner";
import { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { stripe } from "@/lib/stripe";
import { applyRateLimit } from "@/lib/rate-limiter";
import { prisma } from "@/lib/prisma";
import { rejectIfIOSCapacitor } from "@/lib/ios-billing-guard";
import { apiError, fromException } from "@/lib/api-errors";
import { PLAN_BEFORE, billingPeriod, planAsItWas } from "@/lib/billing/billing-period";
import { customerByEmail } from "@/lib/billing/customer-by-email";
import { mayChangePlan, planToChange } from "@/lib/billing/customer-subscriptions";
import { hasLifetime } from "@/lib/billing/lifetime";
import { planNameOf } from "@/lib/billing/live-base-subscription";
import { PLAN_CHANGED } from "@/lib/billing/plan-changed";
import { allowanceFor } from "@/lib/billing/monthly-reset";
import { subscriptionStatusFromStripe } from "@/lib/billing/stripe-status";
import { recordChange } from "@/lib/billing/subscription-history";

/** The plan the page was showing, when it said so. Older pages send no body. */
async function planShown(request: NextRequest): Promise<string | null> {
  const body: unknown = await request.json().catch(() => null);
  const id = (body as { subscriptionId?: unknown } | null)?.subscriptionId;
  return typeof id === "string" && id ? id : null;
}

function notYours(request: NextRequest) {
  return apiError(request, {
    code: "FORBIDDEN",
    message: "This subscription belongs to another account",
    status: 403,
  });
}

export async function POST(request: NextRequest) {
  try {
    const iosBlocked = rejectIfIOSCapacitor(request);
    if (iosBlocked) return iosBlocked;

    const session = await getServerSession(authOptions);

    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Sign in required",
        status: 401,
      });
    }

    const notOwner = await refuseNonOwner(request, session.user.id);
    if (notOwner) return notOwner;

    const rateLimited = await applyRateLimit(request, {
      maxRequests: 5,
      prefix: "reactivate-sub",
      key: session.user.id,
    });
    if (rateLimited) return rateLimited;

    // RA-6939: resolve the customer from the authenticated user's stored
    // stripeCustomerId, not a first-hit email lookup, and act on the user's
    // own subscription rather than an arbitrary status:"all" first hit.
    const dbUser = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: {
        email: true,
        stripeCustomerId: true,
        lifetimeAccess: true,
        subscriptionPlan: true,
        ...PLAN_BEFORE,
      },
    });
    // Signed in to an account that is gone. An email is no proof of whose plan
    // it was.
    if (!dbUser) {
      return apiError(request, { code: "NOT_FOUND", message: "User not found", status: 404 });
    }

    let customerId = dbUser.stripeCustomerId;

    // Back-compat: fall back to email lookup only when no stored id exists.
    if (!customerId) {
      const found = await customerByEmail({
        id: session.user.id,
        email: dbUser.email,
      });
      if (found.somebodyElses) return notYours(request);
      customerId = found.id;
    }

    if (!customerId) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Customer not found",
        status: 404,
      });
    }

    // Prefer the user's stored subscriptionId; otherwise THIS customer's plan.
    // A seat or another add-on is never taken up again in its place.
    const { plan: resolved, somebodyElses } = await planToChange(
      { id: session.user.id, subscriptionId: dbUser.subscriptionId },
      customerId,
    );
    if (somebodyElses) return notYours(request);

    if (!resolved) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "No subscription found",
        status: 404,
      });
    }

    // Whichever way it was resolved (stored id or customer list), the
    // subscription must belong to this customer and must not name another user
    // before Stripe is asked to resume billing on it.
    if (!mayChangePlan(resolved, session.user.id, customerId)) return notYours(request);

    // A page left open can be showing a plan that another has replaced since.
    const shown = await planShown(request);
    if (shown && shown !== resolved.id) {
      return apiError(request, { code: "CONFLICT", message: PLAN_CHANGED, status: 409 });
    }

    // One that stops on a day of its own is taken up again by clearing that day.
    const resumed = await stripe.subscriptions.update(
      resolved.id,
      resolved.cancel_at && !resolved.cancel_at_period_end
        ? { cancel_at: "" }
        : { cancel_at_period_end: false },
    );

    // RA-6939: sync local DB so the app reflects the reactivation without
    // waiting for the webhook. It is written as Stripe has it: a plan that is
    // behind on a payment stays behind. When the account was written to
    // meanwhile, that is newer and stands. Lifetime access follows no plan.
    const status = subscriptionStatusFromStripe(resumed);
    if (!hasLifetime(dbUser) && status) {
      const userId = session.user.id;
      await prisma.$transaction(async (tx) => {
        const { count } = await tx.user.updateMany({
          where: { id: userId, ...planAsItWas(dbUser) },
          data: {
            subscriptionStatus: status,
            // Kept when it was found by email, so it isn't looked for again.
            stripeCustomerId: customerId,
            ...billingPeriod(resumed, dbUser.subscriptionId),
            ...(resumed.id === dbUser.subscriptionId
              ? {}
              : {
                  subscriptionId: resumed.id,
                  subscriptionPlan: planNameOf(resumed),
                  ...allowanceFor(resumed.id, dbUser.subscriptionId),
                }),
          },
        });
        if (count === 0) return;
        const sameSubscription = resumed.id === dbUser.subscriptionId;
        if (status === dbUser.subscriptionStatus && sameSubscription) return;
        await recordChange(tx, {
          userId,
          from: dbUser.subscriptionStatus,
          to: status,
          subscription: resumed,
          sameSubscription,
        });
      });
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    return fromException(request, error, { stage: "reactivate-subscription" });
  }
}
