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
import { planToChange } from "@/lib/billing/customer-subscriptions";
import { ownerAllows, planNameOf } from "@/lib/billing/live-base-subscription";
import { allowanceFor } from "@/lib/billing/monthly-reset";
import { subscriptionStatusFromStripe } from "@/lib/billing/stripe-status";
import { recordChange } from "@/lib/billing/subscription-history";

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
      select: { stripeCustomerId: true, lifetimeAccess: true, ...PLAN_BEFORE },
    });

    let customerId = dbUser?.stripeCustomerId ?? null;

    // Back-compat: fall back to email lookup only when no stored id exists.
    if (!customerId) {
      const found = await customerByEmail({
        id: session.user.id,
        email: session.user.email ?? null,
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
      { id: session.user.id, subscriptionId: dbUser?.subscriptionId ?? null },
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
    const resolvedCustomer =
      typeof resolved.customer === "string" ? resolved.customer : resolved.customer?.id;
    if (resolvedCustomer !== customerId || !ownerAllows(resolved, session.user.id)) {
      return notYours(request);
    }

    const resumed = await stripe.subscriptions.update(resolved.id, {
      cancel_at_period_end: false,
    });

    // RA-6939: sync local DB so the app reflects the reactivation without
    // waiting for the webhook. It is written as Stripe has it: a plan that is
    // behind on a payment stays behind. When the account was written to
    // meanwhile, that is newer and stands. Lifetime access follows no plan.
    const status = subscriptionStatusFromStripe(resumed);
    if (dbUser && !dbUser.lifetimeAccess && status) {
      const userId = session.user.id;
      await prisma.$transaction(async (tx) => {
        const { count } = await tx.user.updateMany({
          where: { id: userId, ...planAsItWas(dbUser) },
          data: {
            subscriptionStatus: status,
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
