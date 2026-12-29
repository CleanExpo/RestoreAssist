import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import { requireClientAuth } from "@/lib/portal/require-client-auth";
import { answerClientRequest, reportQuestions } from "@/lib/estimate/client-approval";
import { toClientApprovals } from "@/lib/portal/client-safe-report";
import { lockReportForPricing } from "@/lib/estimate/report-pricing-lock";

// POST /api/portal/reports/[id]/approvals - Answer a request (bearer JWT).
// RA-8455: `approvalId` is the request on the client's screen. They answer what
// they were asked, so there is nothing to create here and no price to send.
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireClientAuth(request);
  if (!auth.ok) return auth.response;

  const clientId = auth.claims.clientId;
  const { id: reportId } = await params;

  return withIdempotency(request, clientId, async (rawBody) => {
    try {
      let body: any;
      try {
        body = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid JSON body",
          status: 400,
        });
      }
      if (typeof body !== "object" || body === null) body = {};
      const { approvalType, approvalId, status, clientComments } = body;

      // Validate approvalType and status
      if (
        !approvalType ||
        !["SCOPE_OF_WORK", "COST_ESTIMATE"].includes(approvalType)
      ) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid approval type",
          status: 400,
        });
      }

      if (
        !status ||
        !["APPROVED", "REJECTED", "CHANGES_REQUESTED"].includes(status)
      ) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid status",
          status: 400,
        });
      }

      if (clientComments != null && typeof clientComments !== "string") {
        return apiError(request, {
          code: "VALIDATION",
          message: "Comments must be text",
          status: 400,
        });
      }

      // RA-8809: under the report's lock, like every other write that decides
      // what the job costs. The link to this client is read under it too, so
      // an answer can't land after the job has moved to someone else.
      const outcome = await prisma.$transaction(async (tx) => {
        await lockReportForPricing(tx, reportId);
        const report = await tx.report.findFirst({
          where: { id: reportId, clientId },
          select: { id: true },
        });
        if (!report) return null;
        return answerClientRequest(tx, {
          reportId,
          approvalType,
          approvalId,
          status,
          clientComments: clientComments || null,
        });
      });

      if (!outcome) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Report not found",
          status: 404,
        });
      }
      if ("refused" in outcome) {
        return apiError(request, {
          code: "CONFLICT",
          message: outcome.refused,
          status: 409,
        });
      }
      const { id, approvalType: type, status: saved, respondedAt } = outcome.approval;
      return NextResponse.json(
        { approval: { id, approvalType: type, status: saved, respondedAt } },
        { status: 201 },
      );
    } catch (error) {
      console.error("Error creating/updating approval:", error);
      return fromException(request, error, {
        stage: "portal/reports/approvals:upsert",
      });
    }
  });
}

// GET /api/portal/reports/[id]/approvals - Get approvals for a report
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const auth = await requireClientAuth(request);
    if (!auth.ok) return auth.response;

    const clientId = auth.claims.clientId;
    const { id: reportId } = await params;

    // Verify report belongs to this client
    const report = await prisma.report.findFirst({
      where: {
        id: reportId,
        clientId,
      },
      select: { user: { select: { organization: { select: { country: true } } } } },
    });

    if (!report) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Report not found",
        status: 404,
      });
    }

    const approvals = toClientApprovals(
      await reportQuestions(prisma, reportId, clientId),
      report.user.organization?.country,
    );

    return NextResponse.json({ approvals });
  } catch (error) {
    console.error("Error fetching approvals:", error);
    return fromException(request, error, {
      stage: "portal/reports/approvals:list",
    });
  }
}
