import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ApprovalStatus } from "@prisma/client";
import { withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import { assertMoneyViewer, moneySafe } from "@/lib/auth/redact-money";
import {
  invoiceableJobStillHeld,
  resolvePriceableReport,
  type PriceableReport,
} from "@/lib/auth/assert-tenancy";
import { ownRecords } from "@/lib/auth/own-records";
import { recordMutationAudit } from "@/lib/audit-log";
import { lockReportForPricing } from "@/lib/estimate/report-pricing-lock";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; approvalId: string }> },
) {
  const session = await getServerSession(authOptions);

  if (!session?.user?.id) {
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  }
  const userId = session.user.id;
  const { id, approvalId } = await params;

  // RA-8809: who may record the client's answer to a price, asked BEFORE the
  // idempotency layer, which would otherwise replay a stored answer to a caller
  // who has since lost reach.
  const asked = await prisma.reportApproval.findFirst({
    where: { id: approvalId, reportId: id },
    select: { approvalType: true },
  });
  const missing = () =>
    apiError(request, {
      code: "NOT_FOUND",
      message: "Approval not found",
      status: 404,
    });
  if (!asked) return missing();
  let priceable: PriceableReport | null = null;
  if (asked.approvalType === "COST_ESTIMATE") {
    const reach = await resolvePriceableReport(session, id);
    if (!reach.ok) return missing();
    const priceGate = await assertMoneyViewer(session);
    if (!priceGate.ok) {
      return apiError(request, {
        code: priceGate.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
        message: priceGate.reason,
        status: priceGate.status,
      });
    }
    priceable = reach.data;
  }

  // RA-1266: approval decisions are terminal actions — retry must not
  // flip the decision or record a second respondedAt.
  return withIdempotency(request, userId, async (rawBody) => {
    try {
      let parsed: { status?: ApprovalStatus; clientComments?: string } = {};
      try {
        parsed = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid JSON body",
          status: 400,
        });
      }
      const { status, clientComments } = parsed;

      const allowedStatuses: ApprovalStatus[] = ["APPROVED", "REJECTED"];
      if (!status || !allowedStatuses.includes(status)) {
        return apiError(request, {
          code: "VALIDATION",
          message: `Invalid status. Must be one of: ${allowedStatuses.join(", ")}`,
          status: 400,
        });
      }

      const answer = {
        status,
        clientComments: clientComments ?? null,
        respondedAt: new Date(),
      };

      let updated;
      if (priceable) {
        const outcome = await recordCostAnswer(
          id,
          approvalId,
          priceable,
          answer,
        );
        if (outcome.refused) {
          return apiError(request, outcome.refused);
        }
        updated = outcome.approval;
        await recordMutationAudit({
          resource: "report-approval",
          resourceId: approvalId,
          verb: "UPDATE",
          action: "report.approval.respond",
          actorUserId: userId,
          metadata: { reportId: id, status, amount: updated?.amount ?? null },
          request,
        });
      } else {
        const approval = await prisma.reportApproval.findFirst({
          where: { id: approvalId, reportId: id, report: { ...(await ownRecords(userId)) } },
        });
        if (!approval) return missing();
        updated = await prisma.reportApproval.update({
          where: { id: approvalId },
          data: answer,
        });
      }

      // RA-8494: a cost-estimate approval carries its amount.
      return NextResponse.json({ approval: await moneySafe(session, updated) });
    } catch (error) {
      return fromException(request, error, { stage: "approval-respond" });
    }
  });
}

/** RA-8809 — a cost approval is answered once, until it is asked again. */
async function recordCostAnswer(
  reportId: string,
  approvalId: string,
  priceable: PriceableReport,
  answer: {
    status: ApprovalStatus;
    clientComments: string | null;
    respondedAt: Date;
  },
) {
  return prisma.$transaction(async (tx) => {
    await lockReportForPricing(tx, reportId);
    if (!(await invoiceableJobStillHeld(tx, priceable))) {
      return {
        refused: {
          code: "NOT_FOUND",
          message: "Approval not found",
          status: 404,
        },
      } as const;
    }
    const answered = await tx.reportApproval.updateMany({
      where: { id: approvalId, reportId, status: "PENDING" },
      data: answer,
    });
    if (answered.count === 0) {
      return {
        refused: {
          code: "CONFLICT",
          message:
            "This cost approval has already been answered. Request a new one to change it",
          status: 409,
        },
      } as const;
    }
    return {
      approval: await tx.reportApproval.findUnique({
        where: { id: approvalId },
      }),
    } as const;
  });
}
