import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import { requireClientAuth } from "@/lib/portal/require-client-auth";
import { approvalAmountCents } from "@/lib/portal/client-price";
import { lockReportForPricing } from "@/lib/estimate/report-pricing-lock";

// POST /api/portal/reports/[id]/approvals - Create or update approval (bearer JWT)
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireClientAuth(request);
  if (!auth.ok) return auth.response;

  const clientId = auth.claims.clientId;
  const { id: reportId } = await params;

  // RA-1266: find-or-create pattern is race-prone — parallel retries
  // without idempotency can both fail the find and create duplicate rows.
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
      const { approvalType, status, clientComments, amount, seenTotalCents } =
        body;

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

      // Verify report belongs to this client
      const report = await prisma.report.findFirst({
        where: {
          id: reportId,
          clientId,
        },
      });

      if (!report) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Report not found",
          status: 404,
        });
      }

      const answer = {
        status,
        respondedAt: new Date(),
        clientComments: clientComments || null,
      };

      // RA-8809: under the report's lock, like every other write that decides
      // what the job costs.
      const approval = await prisma.$transaction(async (tx) => {
        await lockReportForPricing(tx, reportId);
        // Check if there's already a pending approval for this type
        const pending = await tx.reportApproval.findFirst({
          where: { reportId, approvalType, status: "PENDING" },
          select: { id: true, amount: true },
        });
        if (!pending) {
          return tx.reportApproval.create({
            data: { reportId, approvalType, ...answer, amount: amount || null },
          });
        }
        // RA-8455: the office can ask again at a new price while the client's
        // page is open. An answer to the old price is not one to the new.
        if (
          seenTotalCents !== undefined &&
          seenTotalCents !== approvalAmountCents(pending.amount)
        ) {
          return "price-changed" as const;
        }
        // The client answers the figure they were asked about; their reply
        // cannot change it.
        const answered = await tx.reportApproval.updateMany({
          where: { id: pending.id, status: "PENDING" },
          data: { ...answer, amount: pending.amount ?? (amount || null) },
        });
        if (answered.count === 0) return null;
        return tx.reportApproval.findUnique({ where: { id: pending.id } });
      });

      if (approval === "price-changed") {
        return apiError(request, {
          code: "CONFLICT",
          message:
            "The price has changed since you opened this page. Check the new price, then answer again",
          status: 409,
        });
      }

      if (!approval) {
        return apiError(request, {
          code: "CONFLICT",
          message: "This approval has already been answered",
          status: 409,
        });
      }

      return NextResponse.json({ approval }, { status: 201 });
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
    });

    if (!report) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Report not found",
        status: 404,
      });
    }

    const approvals = await prisma.reportApproval.findMany({
      where: { reportId },
      select: {
        id: true,
        reportId: true,
        approvalType: true,
        status: true,
        amount: true,
        clientComments: true,
        respondedAt: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: { createdAt: "desc" },
      take: 50,
    });

    return NextResponse.json({ approvals });
  } catch (error) {
    console.error("Error fetching approvals:", error);
    return fromException(request, error, {
      stage: "portal/reports/approvals:list",
    });
  }
}
