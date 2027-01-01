/**
 * GET /api/user/trial-status — RA-1241
 *
 * Returns the current user's subscription status and — if on trial — how many
 * whole days remain until `trialEndsAt`. Used by the dashboard TrialBanner to
 * surface urgency ("3 days left — upgrade to keep your reports").
 *
 * Shape:
 *   200 OK { subscriptionStatus: "TRIAL" | "ACTIVE" | ..., trialEndsAt: ISO|null, daysRemaining: number|null }
 *   401   { error: "Unauthorized" }
 *
 * Fire-and-forget friendly: never throws; on DB error returns a safe default.
 */
import { effectivePlan } from "@/lib/billing/effective-plan";
import { NextRequest, NextResponse } from "next/server";
import { getApiSession } from "@/lib/auth/get-api-session";
import { prisma } from "@/lib/prisma";
import { apiError } from "@/lib/api-errors";

export async function GET(request: NextRequest) {
  const session = await getApiSession(request);
  if (!session?.user?.id) {
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  }

  try {
    const user = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: {
        subscriptionStatus: true,
        trialEndsAt: true,
        lifetimeAccess: true,
      } as any,
    });

    const plan = effectivePlan(user as any);
    if (plan.onLicence) {
      // A client's own server has a licence, never a trial.
      return NextResponse.json({
        subscriptionStatus: plan.subscriptionStatus,
        trialEndsAt: null,
        daysRemaining: null,
        lifetimeAccess: false,
      });
    }

    const trialEndsAt = (user as any)?.trialEndsAt ?? null;
    let daysRemaining: number | null = null;
    if (trialEndsAt) {
      const msRemaining = trialEndsAt.getTime() - Date.now();
      daysRemaining = Math.max(
        0,
        Math.ceil(msRemaining / (1000 * 60 * 60 * 24)),
      );
    }

    return NextResponse.json({
      subscriptionStatus: (user as any)?.subscriptionStatus ?? null,
      trialEndsAt: trialEndsAt ? trialEndsAt.toISOString() : null,
      daysRemaining,
      // RA-XXXX — surfaced so TrialBanner can hide for lifetime/owner accounts
      // (e.g. App Store reviewer demo account). Without this, lifetime users
      // saw the urgency banner because the only signal was subscriptionStatus.
      lifetimeAccess: (user as any)?.lifetimeAccess ?? false,
    });
  } catch (err) {
    // Never throw a 500 from a status-surface endpoint — dashboard would
    // swallow the banner silently. Return a safe shape the UI can ignore.
    console.error("[trial-status] db error:", err);
    return NextResponse.json({
      subscriptionStatus: null,
      trialEndsAt: null,
      daysRemaining: null,
      lifetimeAccess: false,
    });
  }
}
