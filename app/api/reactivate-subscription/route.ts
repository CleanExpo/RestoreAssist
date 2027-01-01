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
import { recordChange } from "@/lib/billing/subscription-history";
import { ownerAllows } from "@/lib/billing/live-base-subscription";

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
      select: { stripeCustomerId: true, subscriptionId: true, subscriptionStatus: true },
    });

    let customerId = dbUser?.stripeCustomerId ?? null;

    // Back-compat: fall back to email lookup only when no stored id exists.
    if (!customerId) {
      const customers = await stripe.customers.list({
        email: session.user.email!,
        limit: 1,
      });
      // A billing-email match never adopts a customer that names another user.
      const found = customers.data[0];
      if (found && !ownerAllows(found, session.user.id)) return notYours(request);
      customerId = found?.id ?? null;
    }

    if (!customerId) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Customer not found",
        status: 404,
      });
    }

    // Prefer the user's stored subscriptionId; otherwise resolve THIS
    // customer's subscription.
    let subscriptionId = dbUser?.subscriptionId ?? null;
    if (!subscriptionId) {
      const subscriptions = await stripe.subscriptions.list({
        customer: customerId,
        status: "all",
        limit: 1,
      });
      const sub = subscriptions.data[0];
      if (sub && !ownerAllows(sub, session.user.id)) return notYours(request);
      subscriptionId = sub?.id ?? null;
    }

    if (!subscriptionId) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "No subscription found",
        status: 404,
      });
    }

    // Whichever way it was resolved (stored id or customer list), the
    // subscription must belong to this customer and must not name another user
    // before Stripe is asked to resume billing on it.
    const resolved = await stripe.subscriptions.retrieve(subscriptionId);
    const resolvedCustomer =
      typeof resolved.customer === "string" ? resolved.customer : resolved.customer?.id;
    if (resolvedCustomer !== customerId || !ownerAllows(resolved, session.user.id)) {
      return notYours(request);
    }

    await stripe.subscriptions.update(subscriptionId, {
      cancel_at_period_end: false,
    });

    // RA-6939: sync local DB so the app reflects the reactivation without
    // waiting for the webhook.
    // A webhook that has already said so, or has said something newer, stands.
    const userId = session.user.id;
    const from = dbUser?.subscriptionStatus ?? null;
    if (from !== "ACTIVE") {
      await prisma.$transaction(async (tx) => {
        const { count } = await tx.user.updateMany({
          where: { id: userId, subscriptionStatus: from },
          data: { subscriptionStatus: "ACTIVE" },
        });
        if (count === 0) return;
        await recordChange(tx, { userId, from, to: "ACTIVE", subscription: resolved, sameSubscription: true });
      });
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    return fromException(request, error, { stage: "reactivate-subscription" });
  }
}
