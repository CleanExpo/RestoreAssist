/**
 * POST /api/harness/gate-check
 *
 * Runs a confidence-weighted gate check on AI task output.
 * Returns qualityScore, confidence, decision (AUTO_SHIP | FLAG | RETRY),
 * and per-dimension breakdown.
 *
 * Auth: platform support only (RA-8908: the check spends a platform AI key),
 * plus the TRIAL/ACTIVE/LIFETIME subscription gate.
 *
 * Body:
 *   projectKey      string  — e.g. "scope-quality", "report-builder"
 *   taskId          string? — Linear issue ID for traceability
 *   taskDescription string  — what the AI was asked to do
 *   taskOutput      string  — the AI's output to evaluate
 *   retryCount      number? — previous retry attempts (default 0)
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { runGateCheck } from "@/lib/harness/gate-check";
import { apiError, fromException } from "@/lib/api-errors";
import { hasActiveSubscription } from "@/lib/billing/subscription-gate";
import {
  verifyAdminFromDb,
  verifyPlatformSupportOperator,
} from "@/lib/admin-auth";

export const dynamic = "force-dynamic";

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

    // Subscription gate. RA-7893: shared, owner-aware gate — an invited
    // technician uses the business owner's plan; unknown users are refused.
    if (!(await hasActiveSubscription(session.user.id))) {
      return apiError(request, {
        code: "PAYMENT_REQUIRED",
        message: "Active subscription required",
        status: 402,
      });
    }

    // RA-8908: role ADMIN is every self-registered business owner, so only the
    // platform support allow-list may spend here.
    const operator = await verifyPlatformSupportOperator(
      await verifyAdminFromDb(session),
    );
    if (operator.response) return operator.response;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return apiError(request, {
        code: "VALIDATION",
        message: "Invalid JSON body",
        status: 400,
      });
    }

    const { projectKey, taskId, taskDescription, taskOutput, retryCount } =
      body as Record<string, unknown>;

    if (
      typeof projectKey !== "string" ||
      typeof taskDescription !== "string" ||
      typeof taskOutput !== "string"
    ) {
      return apiError(request, {
        code: "VALIDATION",
        message:
          "projectKey, taskDescription, and taskOutput are required strings",
        status: 400,
      });
    }

    const result = await runGateCheck({
      projectKey,
      taskId: typeof taskId === "string" ? taskId : undefined,
      taskDescription,
      taskOutput,
      retryCount: typeof retryCount === "number" ? retryCount : 0,
    });

    return NextResponse.json({ data: result });
  } catch (err) {
    return fromException(request, err, { stage: "evaluate" });
  }
}

/**
 * GET /api/harness/gate-check?projectKey=scope-quality&limit=20
 *
 * Returns recent gate check records for observability dashboards.
 */
export async function GET(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    // RA-8043c: GateCheck rows have no owner column and every subscriber's
    // POST writes into them, so the list is platform-wide. Only platform
    // support may read it until rows carry an owner.
    const operator = await verifyPlatformSupportOperator(
      await verifyAdminFromDb(session),
    );
    if (operator.response) return operator.response;

    const { searchParams } = new URL(request.url);
    const projectKey = searchParams.get("projectKey") ?? undefined;
    const limit = Math.min(
      parseInt(searchParams.get("limit") ?? "20", 10),
      100,
    );

    const records = await prisma.gateCheck.findMany({
      where: projectKey ? { projectKey } : undefined,
      orderBy: { createdAt: "desc" },
      take: limit,
      select: {
        id: true,
        projectKey: true,
        taskId: true,
        qualityScore: true,
        confidence: true,
        decision: true,
        retryCount: true,
        telegramSent: true,
        createdAt: true,
      },
    });

    return NextResponse.json({ data: records });
  } catch (err) {
    return fromException(request, err, { stage: "list" });
  }
}
