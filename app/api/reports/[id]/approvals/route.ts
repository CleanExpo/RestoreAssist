import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ApprovalType } from "@prisma/client";
import { withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import {
  invoiceableJobStillHeld,
  resolvePriceableReport,
  resolveReportFinancialReach,
  type PriceableReport,
} from "@/lib/auth/assert-tenancy";
import { ownRecords } from "@/lib/auth/own-records";
import { assertMoneyViewer, moneySafe } from "@/lib/auth/redact-money";
import { recordMutationAudit } from "@/lib/audit-log";
import { lockReportForPricing } from "@/lib/estimate/report-pricing-lock";
import { readPricingFreeze } from "@/lib/estimate/pricing-freeze";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getServerSession(authOptions);

    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    const { id } = await params;

    // RA-7769 / D-023: approvals carry amounts, so the organisation widening
    // stops at MANAGER, as it does for invoices.
    const reach = await resolveReportFinancialReach(session);
    if (!reach.ok) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: reach.reason,
        status: reach.status,
      });
    }

    const report = await prisma.report.findFirst({
      where: { AND: [{ id }, reach.data] },
    });

    if (!report) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Report not found",
        status: 404,
      });
    }

    const approvals = await prisma.reportApproval.findMany({
      where: { reportId: id },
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

    // RA-8494: an approval's amount is money.
    return NextResponse.json({ approvals: await moneySafe(session, approvals) });
  } catch (error) {
    return fromException(request, error, { stage: "approvals-get" });
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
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
  const { id } = await params;

  // RA-8809: who may put a price to the client, asked BEFORE the idempotency
  // layer, which would otherwise replay a stored answer to a caller who has
  // since lost reach.
  const peek = await request
    .clone()
    .json()
    .catch(() => null);
  let priceable: PriceableReport | null = null;
  if (peek?.approvalType === ApprovalType.COST_ESTIMATE) {
    const reach = await resolvePriceableReport(session, id);
    if (!reach.ok) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: reach.reason,
        status: reach.status,
      });
    }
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

  // RA-1266: approval row creation — retry without idempotency creates
  // duplicate PENDING approvals on the same report.
  return withIdempotency(request, userId, async (rawBody) => {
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
      const { approvalType, amount: rawAmount } = body;
      const amount = rawAmount != null ? Number(rawAmount) : null;
      if (amount !== null && (!isFinite(amount) || amount < 0)) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Amount must be a non-negative finite number",
          status: 400,
        });
      }

      // Validate approvalType
      if (
        !approvalType ||
        !Object.values(ApprovalType).includes(approvalType)
      ) {
        return apiError(request, {
          code: "VALIDATION",
          message: `Invalid approvalType. Must be one of: ${Object.values(ApprovalType).join(", ")}`,
          status: 400,
        });
      }

      if (priceable) {
        const outcome = await askForCostApproval(id, priceable, amount);
        if ("refused" in outcome) {
          return apiError(request, outcome.refused);
        }
        await recordMutationAudit({
          resource: "report-approval",
          resourceId: outcome.approval.id,
          verb: outcome.replaced ? "UPDATE" : "CREATE",
          action: "report.approval.request",
          actorUserId: userId,
          metadata: {
            reportId: id,
            amount: outcome.approval.amount,
            // The one row is asked again, so what it said before is kept here.
            ...(outcome.replaced ? { replaced: outcome.replaced } : {}),
          },
          request,
        });
        return NextResponse.json(
          { approval: await moneySafe(session, outcome.approval) },
          { status: 201 },
        );
      }

      const report = await prisma.report.findFirst({
        where: {
          id,
          ...(await ownRecords(userId)),
        },
      });

      if (!report) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Report not found",
          status: 404,
        });
      }

      const approval = await prisma.reportApproval.create({
        data: {
          reportId: id,
          approvalType,
          status: "PENDING",
          amount: amount ?? null,
        },
      });

      return NextResponse.json(
        { approval: await moneySafe(session, approval) },
        { status: 201 },
      );
    } catch (error) {
      return fromException(request, error, { stage: "approvals-post" });
    }
  });
}

/**
 * RA-8809 — put the current price to the client. A report holds one cost
 * approval, so asking again re-opens that row for the new figure, until the
 * estimate itself is approved.
 */
async function askForCostApproval(
  reportId: string,
  priceable: PriceableReport,
  requestedAmount: number | null,
) {
  return prisma.$transaction(async (tx) => {
    const refuse = (code: "NOT_FOUND" | "CONFLICT", message: string) =>
      ({
        refused: { code, message, status: code === "CONFLICT" ? 409 : 404 },
      }) as const;

    await lockReportForPricing(tx, reportId);
    if (!(await invoiceableJobStillHeld(tx, priceable))) {
      return refuse("NOT_FOUND", "Report not found");
    }

    const estimate = await tx.estimate.findFirst({
      where: { reportId, userId: priceable.reportOwnerId },
      orderBy: { createdAt: "desc" },
      select: { totalIncGST: true },
    });
    const current = await tx.reportApproval.findUnique({
      where: {
        reportId_approvalType: { reportId, approvalType: "COST_ESTIMATE" },
      },
      select: {
        id: true,
        status: true,
        amount: true,
        respondedAt: true,
        clientComments: true,
      },
    });
    // Read from the report, so it holds with or without a cost approval row.
    if ((await readPricingFreeze(tx, reportId)).estimateFrozen) {
      return refuse(
        "CONFLICT",
        "The estimate is already approved. Use the variation workflow for changes",
      );
    }
    if (!estimate && priceable.colleague) {
      return refuse(
        "CONFLICT",
        "Save the estimate before asking the client to approve it",
      );
    }
    const asked = {
      status: "PENDING",
      amount: requestedAmount ?? estimate?.totalIncGST ?? null,
      requestedAt: new Date(),
      respondedAt: null,
      clientComments: null,
    } as const;

    if (!current) {
      return {
        replaced: null,
        approval: await tx.reportApproval.create({
          data: { reportId, approvalType: "COST_ESTIMATE", ...asked },
        }),
      } as const;
    }
    const { id: currentId, ...replaced } = current;
    return {
      replaced,
      approval: await tx.reportApproval.update({
        where: { id: currentId },
        data: asked,
      }),
    } as const;
  });
}
