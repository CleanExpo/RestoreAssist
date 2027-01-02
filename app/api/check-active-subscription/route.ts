import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { applyRateLimit } from "@/lib/rate-limiter";
import { apiError, fromException } from "@/lib/api-errors";
import { AccountChanged } from "@/lib/billing/billing-period";
import { findPlan } from "@/lib/billing/find-plan";
import { LIFETIME_CREDITS } from "@/lib/billing/lifetime";

const active = (plan: string, creditsRemaining: number | null) =>
  NextResponse.json({
    success: true,
    subscription: { status: "ACTIVE", plan, creditsRemaining },
  });

export async function POST(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);

    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }
    const userId = session.user.id;

    // Rate-limit per authenticated user (session.user.id — IP keys are
    // bypassable on serverless cold starts). This endpoint writes subscription
    // state, so it is not a free read; cap polling/replay abuse.
    const rateLimited = await applyRateLimit(request, {
      maxRequests: 30,
      prefix: "check-active-sub",
      key: userId,
    });
    if (rateLimited) return rateLimited;

    const notFound = (message: string) =>
      apiError(request, { code: "NOT_FOUND", message, status: 404 });

    try {
      const answer = await findPlan(userId);
      switch (answer.found) {
        case "plan":
          return active(answer.name, answer.creditsRemaining);
        case "lifetime":
          return active("Lifetime", LIFETIME_CREDITS);
        case "no-account":
          return notFound("User not found");
        case "no-customer":
          return notFound("No Stripe customer found");
        case "no-plan":
          return NextResponse.json(
            { error: "No active subscription found", foundSubscriptions: answer.subscriptions },
            { status: 404 },
          );
      }
    } catch (err) {
      if (err instanceof AccountChanged) {
        return apiError(request, {
          code: "CONFLICT",
          message: "Your subscription is being updated. Try again in a moment.",
          status: 409,
        });
      }
      // RA-786: do not leak stripeError.message to clients
      return fromException(request, err, { stage: "stripe-list-subscriptions" });
    }
  } catch (err) {
    return fromException(request, err, { stage: "load" });
  }
}
