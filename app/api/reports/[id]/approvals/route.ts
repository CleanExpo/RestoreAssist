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
import {
  askClient,
  priceStillStands,
  reportQuestions,
  retiredAnswers,
} from "@/lib/estimate/client-approval";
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

    const approvals = (await reportQuestions(prisma, id)).map(({ approval, open, lapsed }) => ({
      ...approval,
      // False when it has to be asked again before anyone can answer it.
      open,
      lapsed,
    }));
    const earlier = await retiredAnswers(prisma, id);

    // RA-8494: an approval's amount is money.
    return NextResponse.json({
      approvals: await moneySafe(session, approvals),
      earlier: await moneySafe(session, earlier),
    });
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

      const outcome = await askForApproval(id, userId, approvalType, priceable, amount);
      if ("refused" in outcome) {
        return apiError(request, outcome.refused);
      }
      await recordMutationAudit({
        resource: "report-approval",
        resourceId: outcome.approval.id,
        verb: "CREATE",
        action: "report.approval.request",
        actorUserId: userId,
        metadata: {
          reportId: id,
          approvalType,
          amount: outcome.approval.amount,
        },
        request,
      });
      return NextResponse.json(
        { approval: await moneySafe(session, outcome.approval) },
        { status: 201 },
      );
    } catch (error) {
      return fromException(request, error, { stage: "approvals-post" });
    }
  });
}

/**
 * RA-8809 — put the scope or the current price to the client. The price asked
 * is always the saved estimate's total including GST (RA-8455), so what the
 * client says yes to is what can be approved and invoiced.
 */
async function askForApproval(
  reportId: string,
  userId: string,
  approvalType: ApprovalType,
  priceable: PriceableReport | null,
  requestedAmount: number | null,
) {
  return prisma.$transaction(async (tx) => {
    const refuse = (code: "NOT_FOUND" | "CONFLICT", message: string) =>
      ({
        refused: { code, message, status: code === "CONFLICT" ? 409 : 404 },
      }) as const;

    const ask = async (amount: number | null) => {
      const asked = await askClient(tx, reportId, approvalType, amount, userId);
      return asked.nothingToAsk === undefined
        ? asked
        : refuse("CONFLICT", asked.nothingToAsk);
    };

    await lockReportForPricing(tx, reportId);
    const held = priceable
      ? await invoiceableJobStillHeld(tx, priceable)
      : await tx.report.findFirst({
          where: { id: reportId, ...(await ownRecords(userId)) },
          select: { id: true },
        });
    if (!held) return refuse("NOT_FOUND", "Report not found");

    const freeze = await readPricingFreeze(tx, reportId);
    if (!priceable) {
      if (freeze.scopeApproved) {
        return refuse(
          "CONFLICT",
          "The client has already approved the scope. Use the variation workflow for changes",
        );
      }
      const scope = await tx.scope.findUnique({
        where: { reportId },
        select: { id: true },
      });
      if (!scope) {
        return refuse(
          "CONFLICT",
          "Save the scope before asking the client to approve it",
        );
      }
      return ask(null);
    }

    // Read from the report, so it holds with or without a cost approval row.
    if (freeze.estimateFrozen) {
      return refuse(
        "CONFLICT",
        "The estimate is already approved. Use the variation workflow for changes",
      );
    }
    const estimate = await tx.estimate.findFirst({
      where: { reportId, userId: priceable.reportOwnerId },
      orderBy: { createdAt: "desc" },
      select: { status: true, totalIncGST: true },
    });
    const total = estimate?.totalIncGST ?? null;
    if (total === null) {
      return refuse(
        "CONFLICT",
        "Save the estimate before asking the client to approve it",
      );
    }
    if (total <= 0) {
      return refuse("CONFLICT", "The estimate has no price to approve yet");
    }
    if (!priceStillStands(total, estimate)) {
      return refuse(
        "CONFLICT",
        "This quote is closed, so the client can't be asked to approve it",
      );
    }
    if (requestedAmount !== null && !priceStillStands(requestedAmount, estimate)) {
      return refuse(
        "CONFLICT",
        "The amount does not match the saved estimate. The client is asked about its total including GST",
      );
    }
    return ask(total);
  });
}
