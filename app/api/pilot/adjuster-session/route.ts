/**
 * RA-1131: Adjuster AI Agent API
 *
 * POST /api/pilot/adjuster-session
 *   Runs the adjuster AI agent for a given inspection and returns a structured
 *   recommendation object.
 *
 *   Body: { inspectionId: string }
 *
 *   Gates:
 *   - Session auth (getServerSession)
 *   - Rate limit: 10 requests / 15 min per user (session.user.id)
 *   - Subscription gate: TRIAL | ACTIVE | LIFETIME only
 *   - Atomic credit deduction (updateMany where creditsRemaining >= 1)
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { applyRateLimit } from "@/lib/rate-limiter";
import { runAdjusterAgent } from "@/lib/ai/adjuster-agent";
import {
  deductCreditsAndTrackUsage,
  refundCreditsAndTrackUsage,
  type ReportCharge,
} from "@/lib/report-limits";
import { apiError } from "@/lib/api-errors";
import { assertInspectionTenancy } from "@/lib/auth/assert-tenancy";
import { validateCsrf } from "@/lib/csrf";
import { hasActiveSubscription } from "@/lib/billing/subscription-gate";
import { resourceBillsToCaller } from "@/lib/organization-credits";

export async function POST(request: NextRequest) {
  try {
    const csrfError = validateCsrf(request, { requireOrigin: true });
    if (csrfError) return csrfError;

    // ── 1. Auth ───────────────────────────────────────────────────────────────
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }
    const userId = session.user.id;

    // ── 2. Rate limit (by user ID — rule 10) ──────────────────────────────────
    const rateLimited = await applyRateLimit(request, {
      maxRequests: 10,
      prefix: "adjuster-agent",
      key: userId,
    });
    if (rateLimited) return rateLimited;

    // ── 3. Subscription gate (rule 8) ─────────────────────────────────────────
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, subscriptionStatus: true },
    });
    if (!user) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "User not found",
        status: 404,
      });
    }
    if (!(await hasActiveSubscription(userId))) {
      return apiError(request, {
        code: "PAYMENT_REQUIRED",
        message: "Active subscription required",
        status: 402,
      });
    }

    // ── 4. Parse body ─────────────────────────────────────────────────────────
    const body = (await request.json()) as { inspectionId?: unknown };
    if (!body.inspectionId || typeof body.inspectionId !== "string") {
      return apiError(request, {
        code: "VALIDATION",
        message: "inspectionId is required",
        status: 400,
      });
    }
    const { inspectionId } = body;

    // ── 4b. Tenancy check (RA-6961) ───────────────────────────────────────────
    // Must run BEFORE credit deduction — otherwise a caller can burn their
    // own credit to run the agent (and read the analysis) against another
    // tenant's inspection.
    const tenancy = await assertInspectionTenancy(session, inspectionId);
    if (!tenancy.ok) {
      return NextResponse.json(
        { error: tenancy.reason },
        { status: tenancy.status },
      );
    }

    // ── 4c. RA-7893: the credit is charged to the caller's CURRENT business,
    // so the inspection must belong to that business: never a job its creator
    // made before joining it, whether the caller is that creator or a
    // colleague (an admin passes tenancy on a member's older jobs).
    const inspection = await prisma.inspection.findUnique({
      where: { id: inspectionId },
      select: { createdAt: true },
    });
    if (
      !inspection ||
      !(await resourceBillsToCaller(userId, {
        userId: tenancy.data.userId,
        createdAt: inspection.createdAt,
      }))
    ) {
      return apiError(request, {
        code: "PAYMENT_REQUIRED",
        message: "Active subscription required",
        status: 402,
      });
    }

    // ── 5. Atomic credit deduction (rule 9) ───────────────────────────────────
    let charge: ReportCharge;
    try {
      // The adjuster runs on RestoreAssist's own hosted model, so a trial
      // with no credits left is still refused (trial full plan stops at the
      // platform's AI).
      charge = await deductCreditsAndTrackUsage(userId, undefined, {
        aiKeySource: "platform",
      });
    } catch (creditError) {
      if (
        creditError instanceof Error &&
        creditError.message === "INSUFFICIENT_CREDITS"
      ) {
        return apiError(request, {
          code: "PAYMENT_REQUIRED",
          message: "No credits remaining. Please subscribe to continue.",
          status: 402,
        });
      }
      throw creditError;
    }

    // ── 6. Run adjuster agent ─────────────────────────────────────────────────
    // The credit was deducted above, BEFORE this slow external call. If the
    // agent 404s/throws, the user has been charged for a result they never
    // received (RA-6968) — refund the deducted credit before surfacing the
    // error. refundCreditsAndTrackUsage is best-effort and never throws, so it
    // cannot mask the original failure nor double-charge the happy path.
    let recommendation: Awaited<ReturnType<typeof runAdjusterAgent>>;
    try {
      recommendation = await runAdjusterAgent(inspectionId);
    } catch (agentError) {
      await refundCreditsAndTrackUsage(userId, charge);
      throw agentError;
    }

    return NextResponse.json({ data: recommendation }, { status: 200 });
  } catch (error) {
    // Narrow to the inspection-not-found case ONLY. runAdjusterAgent throws
    // `Inspection not found: <id>` for a missing inspection. A broad
    // includes("not found") also matched deduct failures like "Admin user not
    // found", mislabelling an internal error as a 404 "Inspection not found".
    if (
      error instanceof Error &&
      error.message.startsWith("Inspection not found")
    ) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      });
    }

    return apiError(request, {
      code: "INTERNAL",
      message: "Internal server error",
      status: 500,
      err: error,
      stage: "adjuster-session:post",
    });
  }
}
