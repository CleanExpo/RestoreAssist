/**
 * RA-876: Estimate status transition — PATCH /api/estimates/[id]/status
 *
 * Transitions an Estimate between workflow states. On transition to
 * INTERNAL_REVIEW, runs the billing-completeness-check — returns 422 with
 * blockers if any are present, 200 with warnings otherwise.
 *
 * Body:
 *   { status: "INTERNAL_REVIEW" | "SENT" | "CLIENT_REVIEW" | "APPROVED" | "LOCKED" | "DRAFT" | "REJECTED" | "EXPIRED" | "WITHDRAWN" }
 *
 * RA-1365 (2026-04-21) — enum expanded. SENT separates "emailed" from
 * "under active client review"; REJECTED/EXPIRED/WITHDRAWN are terminal
 * outcomes for declined / timed-out / retracted quotes (previously
 * stranded in CLIENT_REVIEW or force-LOCKED).
 *
 * Auth: getServerSession required, and the caller must be able to price the
 * estimate's report (RA-8809).
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  checkBillingCompleteness,
  type EstimateForCheck,
} from "@/lib/billing-completeness-check";
import { recordMutationAudit } from "@/lib/audit-log";
import { apiError, fromException } from "@/lib/api-errors";
import {
  ALLOWED_STATUSES,
  LEGAL_TRANSITIONS,
  isEstimateStatus,
  type EstimateStatus,
} from "@/lib/estimate-status";
import { freezeEstimateApprovalSnapshot } from "@/lib/estimate/approval-snapshot";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import {
  invoiceableJobStillHeld,
  resolvePriceableReport,
} from "@/lib/auth/assert-tenancy";
import { lockReportForPricing } from "@/lib/estimate/report-pricing-lock";
import {
  raiseDepositInvoice,
  type DepositOutcome,
} from "@/lib/invoices/deposit-invoice";

export async function PATCH(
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
    const body = (await request.json().catch(() => null)) as {
      status?: unknown;
    } | null;

    if (!body || !isEstimateStatus(body.status)) {
      return apiError(request, {
        code: "VALIDATION",
        message: `status must be one of ${ALLOWED_STATUSES.join(", ")}`,
        status: 400,
      });
    }

    // Load the estimate with the projections the check needs
    const estimate = await prisma.estimate.findUnique({
      where: { id },
      select: {
        id: true,
        userId: true,
        reportId: true,
        status: true,
        version: true,
        subtotalExGST: true,
        totalIncGST: true,
        estimatedDuration: true,
        metadata: true,
        scope: {
          select: {
            scopeType: true,
            siteVariables: true,
            complianceNotes: true,
          },
        },
        lineItems: {
          select: {
            category: true,
            description: true,
            qty: true,
            subtotal: true,
          },
          take: 500,
        },
      },
    });

    if (!estimate) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Estimate not found",
        status: 404,
      });
    }

    // RA-8809: the report's owner, or the owner or a manager of their business.
    const priceable = await resolvePriceableReport(session, estimate.reportId);
    if (!priceable.ok || estimate.userId !== priceable.data.reportOwnerId) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Estimate not found",
        status: 404,
      });
    }
    const actorId = session.user.id;

    const currentStatus = estimate.status as EstimateStatus;
    if (!LEGAL_TRANSITIONS[currentStatus]?.includes(body.status)) {
      return apiError(request, {
        code: "CONFLICT",
        message: `Cannot transition estimate from ${currentStatus} to ${body.status}`,
        status: 409,
      });
    }

    // Run the completeness check only when transitioning to INTERNAL_REVIEW.
    // Other transitions (e.g. CLIENT_REVIEW → APPROVED) are not gated here.
    let warnings:
      ReturnType<typeof checkBillingCompleteness>["warnings"] | null = null;
    if (body.status === "INTERNAL_REVIEW") {
      // Parse affected area + scope item count from scope.siteVariables / scope lines
      // (siteVariables is a JSON blob with { affectedAreaM2, ... })
      let affectedAreaM2: number | null = null;
      let s760ChecklistCompleted: boolean | null = null;
      try {
        if (estimate.scope?.siteVariables) {
          const sv = JSON.parse(estimate.scope.siteVariables);
          if (typeof sv?.affectedAreaM2 === "number") {
            affectedAreaM2 = sv.affectedAreaM2;
          }
          if (typeof sv?.s760ChecklistCompleted === "boolean") {
            s760ChecklistCompleted = sv.s760ChecklistCompleted;
          }
        }
      } catch {
        /* malformed siteVariables — fall through */
      }

      const input: EstimateForCheck = {
        subtotalExGST: estimate.subtotalExGST,
        estimatedDuration: estimate.estimatedDuration,
        metadata: estimate.metadata,
        lineItems: estimate.lineItems,
        scope: estimate.scope
          ? {
              scopeType: estimate.scope.scopeType,
              scopeItemCount: estimate.lineItems.length > 0 ? null : 1,
              affectedAreaM2,
              s760ChecklistCompleted,
            }
          : null,
      };

      const result = checkBillingCompleteness(input);

      if (!result.complete) {
        // Domain-specific 422 — keeps the existing shape so the UI can
        // iterate `blockers` and `warnings`. Matches apiError envelope
        // only on the top-level `error` field.
        return NextResponse.json(
          {
            error: {
              code: "VALIDATION",
              message: "Billing incomplete",
            },
            blockers: result.blockers,
            warnings: result.warnings,
          },
          { status: 422 },
        );
      }

      warnings = result.warnings;
    }

    // Bound outside the callback: the isEstimateStatus narrowing of
    // `body.status` does not carry into a closure.
    const nextStatus = body.status;
    const changedMeanwhile = {
      code: "CONFLICT",
      message: "Estimate status changed before this transition completed",
      status: 409,
    } as const;
    // RA-8809: under the report's lock, so a save, a new question to the client
    // or a role change cannot slip between the checks and the write.
    const outcome = await prisma.$transaction(async (tx) => {
      await lockReportForPricing(tx, estimate.reportId);
      if (!(await invoiceableJobStillHeld(tx, priceable.data))) {
        return {
          refused: {
            code: "NOT_FOUND",
            message: "Estimate not found",
            status: 404,
          },
        } as const;
      }

      let approval: { id: string; respondedAt: Date } | null = null;
      if (nextStatus === "APPROVED") {
        const row = await tx.reportApproval.findFirst({
          where: {
            reportId: estimate.reportId,
            approvalType: "COST_ESTIMATE",
            status: "APPROVED",
            respondedAt: { not: null },
          },
          select: { id: true, respondedAt: true, amount: true },
        });
        const refuse = (message: string) =>
          ({ refused: { code: "CONFLICT", message, status: 409 } }) as const;
        if (!row?.respondedAt) {
          return refuse(
            "Client cost approval is required before the estimate can be approved",
          );
        }
        // On a colleague's job the client must have said yes to a figure.
        if (row.amount === null && priceable.data.colleague) {
          return refuse(
            "The client cost approval has no amount. Request a new cost approval for the current estimate total",
          );
        }
        if (
          row.amount !== null &&
          Math.abs(row.amount - (estimate.totalIncGST ?? 0)) > 0.01
        ) {
          return refuse(
            "Client approval amount does not match the current estimate total",
          );
        }
        approval = { id: row.id, respondedAt: row.respondedAt };
      }

      // `version` too: a save since the figures above were read must not be
      // approved on their strength.
      const transitioned = await tx.estimate.updateMany({
        where: {
          id,
          userId: priceable.data.reportOwnerId,
          status: currentStatus,
          version: estimate.version,
        },
        data: {
          status: nextStatus,
          updatedBy: actorId,
          ...(approval
            ? {
                approvedAt: approval.respondedAt,
                approverName: "Client portal approval",
                approverRole: "CLIENT",
              }
            : {}),
        },
      });
      if (transitioned.count === 0) return { refused: changedMeanwhile };

      if (nextStatus === "APPROVED") {
        await freezeEstimateApprovalSnapshot(tx, {
          estimateId: id,
          userId: actorId,
          version: estimate.version,
          pricingUserId: estimate.userId,
        });
      }

      return {
        updated: await tx.estimate.findUnique({ where: { id } }),
        clientApprovalId: approval?.id,
      } as const;
    });

    if (outcome.refused) {
      return apiError(request, outcome.refused);
    }

    // Founder ruling 17/12/2026: when the terms for this job ask for a deposit,
    // a draft deposit invoice is raised on acceptance. Best effort and outside
    // the approval transaction: a numbering clash must never undo the client's
    // yes. It is idempotent, so POST /api/estimates/[id]/deposit-invoice can
    // raise it again if this attempt fails.
    let deposit: DepositOutcome | undefined;
    if (nextStatus === "APPROVED") {
      try {
        deposit = await raiseDepositInvoice(id, actorId);
      } catch (e) {
        deposit = {
          raised: false,
          reason: `The deposit invoice could not be raised: ${e instanceof Error ? e.message : "unknown error"}`,
        };
      }
    }

    await recordMutationAudit({
      resource: "estimate",
      resourceId: id,
      verb: "UPDATE",
      action: "estimate.status.transition",
      actorUserId: actorId,
      metadata: {
        from: currentStatus,
        to: nextStatus,
        ...(warnings ? { warnings } : {}),
        ...(outcome.clientApprovalId
          ? { clientApprovalId: outcome.clientApprovalId }
          : {}),
      },
      request,
    });

    return NextResponse.json({
      data: outcome.updated,
      ...(warnings ? { warnings } : {}),
      ...(deposit ? { deposit } : {}),
    });
  } catch (err) {
    return fromException(request, err, { stage: "estimate-status-patch" });
  }
}
