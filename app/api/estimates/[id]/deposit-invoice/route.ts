/**
 * POST /api/estimates/[id]/deposit-invoice — raise (or return) the draft
 * deposit invoice for an accepted quote. Normally raised automatically when
 * the client accepts; this is the retry. Idempotent.
 */
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import { resolvePriceableReport } from "@/lib/auth/assert-tenancy";
import { raiseDepositInvoice } from "@/lib/invoices/deposit-invoice";

export async function POST(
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
    const priceGate = await assertMoneyViewer(session);
    if (!priceGate.ok) {
      return apiError(request, {
        code: priceGate.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
        message: priceGate.reason,
        status: priceGate.status,
      });
    }
    const { id } = await params;
    const estimate = await prisma.estimate.findUnique({
      where: { id },
      select: { userId: true, reportId: true },
    });
    const priceable = estimate
      ? await resolvePriceableReport(session, estimate.reportId)
      : null;
    if (
      !estimate ||
      !priceable?.ok ||
      estimate.userId !== priceable.data.reportOwnerId
    ) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Estimate not found",
        status: 404,
      });
    }
    const outcome = await raiseDepositInvoice(id, session.user.id);
    if (!outcome.raised) {
      return apiError(request, {
        code: "CONFLICT",
        message: outcome.reason,
        status: 409,
      });
    }
    return NextResponse.json({ data: outcome });
  } catch (error) {
    return fromException(request, error, { stage: "estimate-deposit-invoice" });
  }
}
