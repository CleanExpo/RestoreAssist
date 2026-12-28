import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { recordMutationAudit } from "@/lib/audit-log";
import { apiError, fromException } from "@/lib/api-errors";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import { resolvePriceableReport } from "@/lib/auth/assert-tenancy";
import { ownRecords } from "@/lib/auth/own-records";
import { retireClientAnswer } from "@/lib/estimate/client-approval";
import { lockReportForPricing } from "@/lib/estimate/report-pricing-lock";

/**
 * GET /api/estimates/[id] — fetch a single estimate with full line items
 * and commercial params, for a caller who may price its report (RA-8809).
 *
 * Closes RA-1268 (GET-by-id missing — UI couldn't retrieve a single
 * estimate, forcing round-trips through parent report).
 */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(_request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }
    // RA-8494: prices only for a caller who may see money (never a technician).
    const priceGate = await assertMoneyViewer(session);
    if (!priceGate.ok) {
      return apiError(_request, {
        code: priceGate.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
        message: priceGate.reason,
        status: priceGate.status,
      });
    }

    const { id } = await params;

    const estimate = await prisma.estimate.findUnique({
      where: { id },
      include: {
        lineItems: {
          orderBy: { displayOrder: "asc" },
        },
      },
    });

    const priceable = estimate
      ? await resolvePriceableReport(session, estimate.reportId)
      : null;
    if (
      !estimate ||
      !priceable?.ok ||
      estimate.userId !== priceable.data.reportOwnerId
    ) {
      // Return 404 (not 403) so we don't leak existence
      return apiError(_request, {
        code: "NOT_FOUND",
        message: "Not found",
        status: 404,
      });
    }

    return NextResponse.json({ estimate });
  } catch (error) {
    return fromException(_request, error, { stage: "get" });
  }
}

/**
 * DELETE /api/estimates/[id] — soft-delete an estimate. Only allowed in
 * DRAFT or INTERNAL_REVIEW status; LOCKED / APPROVED estimates require
 * going through the status workflow to avoid compliance audit gaps.
 *
 * Cascade: line items are removed too (relation onDelete: Cascade).
 */
export async function DELETE(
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
    // RA-8494: prices only for a caller who may see money (never a technician).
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
      select: { id: true, userId: true, reportId: true, status: true, version: true },
    });

    // Deleting stays with the account the estimate is saved under, and only
    // while its report is still theirs to price.
    const priceable =
      estimate && estimate.userId === session.user.id
        ? await resolvePriceableReport(session, estimate.reportId)
        : null;
    if (!estimate || !priceable?.ok || priceable.data.colleague) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Not found",
        status: 404,
      });
    }

    // Guard rail: block deletion of locked / approved estimates. If the
    // user genuinely needs to remove one they should change status first
    // (auditable transition). This prevents silent removal of estimates
    // that may already be referenced by an invoice.
    if (estimate.status === "LOCKED" || estimate.status === "APPROVED") {
      return apiError(request, {
        code: "CONFLICT",
        message:
          "Cannot delete a LOCKED or APPROVED estimate. Change its status first via the status workflow.",
        status: 409,
      });
    }

    // Under the report's lock, and only the row checked above: a save or a move
    // since then means this delete was asked of a different quote.
    const outcome = await prisma.$transaction(async (tx) => {
      await lockReportForPricing(tx, estimate.reportId);
      const removed = await tx.estimate.deleteMany({
        where: {
          id,
          status: estimate.status,
          version: estimate.version,
          ...(await ownRecords(session.user.id)),
        },
      });
      if (removed.count !== 1) return null;
      return {
        retired: await retireClientAnswer(tx, estimate.reportId, "COST_ESTIMATE"),
      };
    });
    if (!outcome) {
      return apiError(request, {
        code: "CONFLICT",
        message: "This estimate changed while it was being deleted. Check it, then try again",
        status: 409,
      });
    }

    await recordMutationAudit({
      resource: "estimate",
      resourceId: id,
      verb: "DELETE",
      action: "estimate.delete",
      actorUserId: session.user.id,
      metadata: {
        previousStatus: estimate.status,
        ...(outcome.retired ? { retiredClientAnswer: outcome.retired } : {}),
      },
      request,
    });

    return NextResponse.json({ deleted: true, id });
  } catch (error) {
    return fromException(request, error, { stage: "delete" });
  }
}
