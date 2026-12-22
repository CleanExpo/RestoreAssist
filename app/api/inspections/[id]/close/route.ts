/**
 * POST /api/inspections/[id]/close
 *
 * Terminal-state transition for an inspection. Atomically:
 *   1. Re-validates the close preconditions (canTransition).
 *   2. CAS-updates Inspection.status IN_BILLING → CLOSED.
 *   3. Writes append-only ProgressTransition + AuditLog rows.
 *
 * Returns 200 on success and fires SP-E's `exportClosedJobToBYOKStorage`
 * fire-and-forget (rule 13 — failures don't propagate to the user).
 *
 * Returns 409 with `{ error, missing[], reasons[] }` when a precondition is
 * unmet (mirrors rule 23 evidence-gated promotion). `reasons` carries the
 * plain-English close-readiness blockers (open WHS incidents, pending
 * variations) so the office can act on them.
 *
 * Plan ref: docs/superpowers/plans/2026-05-14-sp-a-job-close.md Task 7.
 */
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { ClaimState, InspectionStatus, Prisma } from "@prisma/client";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { canSeeMoney } from "@/lib/auth/redact-money";
import { assertReportTenancy, resolveInspectionWrite } from "@/lib/auth/assert-tenancy";
import { withIdempotency } from "@/lib/idempotency";
import { canTransition } from "@/lib/lifecycle/inspection-state-machine";
import { loadTransitionContext } from "@/lib/lifecycle/load-context";
import { jobInvoiceOwnerIds } from "@/lib/lifecycle/inspection-invoice";
import { writeLifecycleTransition } from "@/lib/audit/lifecycle-event";
import { exportClosedJobToBYOKStorage } from "@/lib/queue/exportClosedJobToBYOKStorage";
import { deriveRestorationIncident } from "@/lib/analytics/deriveRestorationIncident";
import { onNextAction } from "@/lib/lifecycle/subscribers/next-action";
import { scheduleZohoInspectionPush } from "@/lib/integrations/zoho/queue";
import { dispatchReviewAskNotification } from "@/lib/pulse/review-ask";
import {
  ClaimProgressMirrorConflict,
  mirrorClaimProgressLifecycleState,
} from "@/lib/claim-progress/mirror-lifecycle-state";
import { loadClaimInvoices, settlementForClose } from "@/lib/progress/guards/claim-invoices";
import { apiError, fromException } from "@/lib/api-errors";
import { closeReadinessChecks } from "@/lib/progress/guards/close-readiness";
import { isCloseConflict, lockCloseEvidence } from "@/lib/progress/lock-close-evidence";
import {
  canPerformTransition,
  resolveProgressRole,
} from "@/lib/progress/permissions";

// Jobs that skip Claim Progress can stay at INTAKE, so readiness evidence decides closure for both claim types.
const UNCLOSABLE_CLAIM_STATES = new Set<ClaimState>([
  ClaimState.WHS_HOLD,
  ClaimState.DISPUTED,
  ClaimState.WITHDRAWN,
]);
const UNCLOSABLE_REASON: Partial<Record<ClaimState, string>> = {
  [ClaimState.WHS_HOLD]: "Clear the WHS hold in Claim Progress before closing the job.",
  [ClaimState.DISPUTED]: "The claim is in dispute. Resolve the dispute before closing the job.",
  [ClaimState.WITHDRAWN]: "The claim was withdrawn, so the job can't be closed as completed.",
};

interface RouteParams {
  params: Promise<{ id: string }>;
}

interface CloseRequestBody {
  closeSummary?: string;
}

export async function POST(request: NextRequest, { params }: RouteParams) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  }
  const userId = session.user.id;
  const { id: inspectionId } = await params;

  return withIdempotency(request, userId, async (rawBody) => {
    let body: CloseRequestBody;
    try {
      body = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      return apiError(request, {
        code: "VALIDATION",
        message: "Invalid JSON body",
        status: 400,
      });
    }
    const closeSummary = body.closeSummary?.trim();
    if (!closeSummary) {
      return apiError(request, {
        code: "VALIDATION",
        message: "closeSummary required",
        status: 400,
      });
    }

    // Resolve close authority from the current database row, never the JWT's
    // long-lived role claim. Passing that fresh role into the tenancy helper
    // also lets a newly promoted ADMIN take the intended global admin path.
    const currentUser = await prisma.user.findUnique({
      where: { id: userId },
      select: { role: true, isJuniorTechnician: true },
    });
    if (!currentUser) {
      return apiError(request, {
        code: "FORBIDDEN",
        message: "Forbidden",
        status: 403,
      });
    }
    const actorRole = resolveProgressRole({
      userRole: currentUser.role,
      isJuniorTechnician: currentUser.isJuniorTechnician,
    });
    if (
      !canPerformTransition(actorRole, ClaimState.INVOICE_PAID, "close_claim")
    ) {
      return apiError(request, {
        code: "FORBIDDEN",
        message: "Forbidden",
        status: 403,
      });
    }

    const freshRoleSession = {
      ...session,
      user: { ...session.user, role: currentUser.role },
    };

    // Tenancy gate before the transaction. Admin bypass handled inside.
    // RA-6800 — resolve write scopes here (before $transaction opens) so the
    // CAS writes inside the tx re-assert ownership atomically.
    const tenancy = await resolveInspectionWrite(
      freshRoleSession,
      inspectionId,
    );
    if (!tenancy.ok) {
      return NextResponse.json(
        { error: tenancy.reason },
        { status: tenancy.status },
      );
    }

    try {
      // Resolve invoice accounts through the shared client before opening the transaction.
      const owner = await prisma.inspection.findFirst({
        where: tenancy.data.inspectionManyWhere,
        select: { userId: true, workspaceId: true, createdAt: true, reportId: true },
      });
      if (!owner) return NextResponse.json({ error: "Inspection not found" }, { status: 404 });
      const invoiceOwnerIds = await jobInvoiceOwnerIds(owner);
      // Reaching a job through its workspace doesn't prove access to its report.
      const canOpenReport =
        !owner.reportId || (await assertReportTenancy(freshRoleSession, owner.reportId)).ok;
      const result = await prisma.$transaction(async (tx) => {
        const job = await lockCloseEvidence(tx, { inspectionId, owner });
        if (!job || job.wrongReport) throw new ClaimProgressMirrorConflict("Inspection ownership changed");
        if (job.reportId !== owner.reportId) throw new ClaimProgressMirrorConflict("Report link changed");

        const ctx = await loadTransitionContext(
          tx,
          inspectionId,
          invoiceOwnerIds,
        );
        const gate = canTransition(
          InspectionStatus.IN_BILLING,
          InspectionStatus.CLOSED,
          ctx,
        );
        if (!gate.ok) {
          // Paid, but not matched to the bank yet: "mark it paid" would mislead.
          const onlyReconcile = ctx.invoiceStatus === "PAID" && ctx.invoiceHasUnreconciledPayment;
          if (onlyReconcile && gate.missing.includes("invoice_paid")) {
            return {
              code: 409 as const,
              error: "Preconditions not met",
              missing: gate.missing.filter((key) => key !== "invoice_paid"),
              financial: true,
              reasons: ["Reconcile the payment on this job's invoice before closing the job."],
            };
          }
          return {
            code: 409 as const,
            error: "Preconditions not met",
            missing: gate.missing,
            financial: gate.missing.includes("invoice_paid"),
          };
        }

        // Record the claim's real current Progress state in the audit trail
        // (it was hard-coded to INVOICE_PAID). No row = progress never
        // started; INVOICE_PAID remains the lifecycle-mapped default.
        // The job's claim: keyed by the job, or (older rows) only by the
        // job's report. The report comes from the job row read in scope. A
        // claim on this report that names another job is never skipped: it
        // may be disputed or on hold, so the link must be put right first.
        const progressSelect = {
          id: true,
          reportId: true,
          inspectionId: true,
          currentState: true,
          version: true,
        } as const;
        let progress = await tx.claimProgress.findFirst({
          where: {
            inspectionId,
            ...(tenancy.data.childInspectionFilter && {
              inspection: tenancy.data.childInspectionFilter,
            }),
          },
          select: progressSelect,
        });
        const reportOnly = !progress && job.reportId !== null;
        if (reportOnly) {
          progress = await tx.claimProgress.findFirst({
            where: { reportId: job.reportId! },
            select: progressSelect,
          });
        }
        if (progress && !canOpenReport) {
          return {
            code: 409 as const,
            error: "Job can't be closed yet",
            missing: [] as string[],
            reasons: ["This job's claim sits on a report you can't open. Ask a manager to close the job."],
          };
        }
        if (progress && reportOnly && progress.inspectionId !== null) {
          return {
            code: 409 as const,
            error: "Job can't be closed yet",
            missing: [] as string[],
            reasons: ["The claim for this report is linked to a different job. Check the claim's job link before closing this one."],
          };
        }
        if (progress && progress.reportId !== job.reportId) {
          return {
            code: 409 as const,
            error: "Job can't be closed yet",
            missing: [] as string[],
            reasons: ["The claim is linked to a different report. Check the report link before closing the job."],
          };
        }

        const readiness = await closeReadinessChecks(tx, inspectionId);
        if (!readiness.passed) {
          return {
            code: 409 as const,
            error: "Job can't be closed yet",
            missing: [] as string[],
            reasons: [
              readiness.reason ?? "This job can't be closed yet. Check the job.",
            ],
          };
        }
        const closeGuardSnapshot = readiness.snapshot;

        if (progress && UNCLOSABLE_CLAIM_STATES.has(progress.currentState)) {
          return {
            code: 409 as const,
            error: "Job can't be closed yet",
            missing: [] as string[],
            reasons: [UNCLOSABLE_REASON[progress.currentState] ?? "Complete the outstanding steps in Claim Progress before closing the job."],
          };
        }

        // A paid job invoice can hide an unpaid variation even before
        // Progress starts or after Progress has closed the claim.
        if (job.reportId) {
          const settlement = await settlementForClose(
            tx,
            await loadClaimInvoices(tx, job.reportId),
            invoiceOwnerIds,
          );
          if (!settlement.settled) {
            return {
              code: 409 as const,
              error: "Job can't be closed yet",
              missing: [] as string[],
              financial: true,
              reasons: [
                canOpenReport && settlement.onlyReconcile
                  ? settlement.reason
                  : canOpenReport
                  ? `Every invoice on this claim must be paid first: ${settlement.reason}`
                  : "Every invoice on this claim must be paid first. Ask a manager to check the invoices.",
              ],
            };
          }
        }
        const fromState = progress?.currentState ?? ClaimState.INVOICE_PAID;

        // CAS — only flip from IN_BILLING. Concurrent calls or status drift
        // surface as a 409 with the synthetic missing key 'status_drift'.
        const completedAt = new Date();
        const cas = await tx.inspection.updateMany({
          where: {
            ...tenancy.data.inspectionManyWhere,
            status: InspectionStatus.IN_BILLING,
          },
          data: {
            status: InspectionStatus.CLOSED,
            completedAt,
            closeSummary,
          },
        });
        if (cas.count === 0) {
          return {
            code: 409 as const,
            error: "Inspection status drifted",
            missing: ["status_drift"],
          };
        }

        // Progress can close first. Keep CLOSED as the audit's fromState
        // for JOB_CLOSED, preserving the claim's original closedAt.
        const alreadyClosed = fromState === ClaimState.CLOSED;

        // An older claim keyed only by the report is linked to its job here,
        // so the audit row (writeLifecycleTransition), the mirror below and
        // a later reopen all find it by the job, as they do for every other
        // claim. Conditional: a claim linked meanwhile is left alone and the
        // close rolls back.
        if (progress?.inspectionId === null) {
          const linked = await tx.claimProgress.updateMany({
            where: { id: progress.id, inspectionId: null, version: progress.version },
            data: { inspectionId },
          });
          if (linked.count === 0) throw new ClaimProgressMirrorConflict();
        }

        const transition = await writeLifecycleTransition({
          inspectionId,
          fromState,
          toState: ClaimState.CLOSED,
          transitionKey: "close_claim",
          actorUserId: userId,
          actorRole,
          actorName: session.user.name ?? "User",
          guardSnapshot: {
            softGaps: gate.softGaps,
            closeReadiness: closeGuardSnapshot,
            preconditions: {
              invoice_paid:
                ctx.invoiceStatus === "PAID" &&
                !ctx.invoiceHasUnreconciledPayment,
              report_sent: Boolean(ctx.reportDeliveredAt),
            },
            evidence: {
              invoiceStatus: ctx.invoiceStatus,
              invoiceHasUnreconciledPayment: ctx.invoiceHasUnreconciledPayment,
              reportStatus: ctx.reportStatus,
              reportDeliveredAt: ctx.reportDeliveredAt?.toISOString() ?? null,
            },
          } as Prisma.InputJsonValue,
          auditAction: "JOB_CLOSED",
          prismaTx: tx,
        });

        if (!progress) {
          // A late claim has never passed the state checks. Roll back the
          // inspection and audit together, and never mirror an unchecked row.
          const appeared = await tx.claimProgress.findFirst({
            where: {
              OR: [
                { inspectionId },
                ...(job.reportId ? [{ reportId: job.reportId }] : []),
              ],
            },
            select: { id: true },
          });
          if (appeared) throw new ClaimProgressMirrorConflict();
        } else if (!alreadyClosed) {
          await mirrorClaimProgressLifecycleState(tx, {
            inspectionId,
            childInspectionFilter: tenancy.data.childInspectionFilter,
            previousState: fromState,
            currentState: ClaimState.CLOSED,
            closedAt: completedAt,
            expectedVersion: progress.version,
            expectedId: progress.id,
          });
        }

        return {
          code: 200 as const,
          transitionId: transition.id,
          completedAt,
        };
      });

      if (result.code !== 200) {
        const financial = "financial" in result && result.financial;
        const hideMoney = financial && !(await canSeeMoney(freshRoleSession));
        return NextResponse.json(
          {
            error: result.error,
            missing: hideMoney ? result.missing.filter((key) => key !== "invoice_paid") : result.missing,
            reasons: hideMoney
              ? ["Ask the office to check the job before closing it."]
              : "reasons" in result ? result.reasons : [],
          },
          {
            status: result.code,
            // Readiness and financial access can both change before a retry.
            headers: { "X-RestoreAssist-Idempotency-No-Cache": "true" },
          },
        );
      }

      // P1 #11.1 — fire-and-forget next-action nudge ("ready to hand over").
      void onNextAction(inspectionId, InspectionStatus.CLOSED).catch((err) =>
        console.error("[next-action] CLOSED nudge failed:", err),
      );
      scheduleZohoInspectionPush(inspectionId);

      // RA-6917 Phase 1 — fire-and-forget de-identified incident derivation for
      // the permanent restoration data asset. Never blocks or fails job close.
      void deriveRestorationIncident(inspectionId).catch((err) =>
        console.error(
          `[data-asset] incident derivation failed for ${inspectionId}:`,
          err,
        ),
      );

      // RA-6952 (Pulse P0) — fire-and-forget one-shot review-ask. Fired
      // synchronously from this close transition, so "within 24h of close"
      // is immediate; suppressed (not sent) when the toggle is off, the
      // client opted out, no recipient, no review URL is configured, or the
      // Mailtrap env is unset — never blocks or fails job close.
      void dispatchReviewAskNotification(inspectionId).catch((err) =>
        console.error(
          `[pulse] review-ask dispatch failed for ${inspectionId}:`,
          err,
        ),
      );

      // Fire-and-forget SP-E export (rule 13). On success, persist the
      // storage key so the UI can surface the closed package later.
      exportClosedJobToBYOKStorage(inspectionId)
        .then(async ({ storageKey }) => {
          if (!storageKey) return;
          await prisma.inspection.update({
            where: tenancy.data.inspectionWhere,
            data: { closePackageStorageKey: storageKey },
          });
        })
        .catch((err) => {
          console.error(`[close] SP-E mirror failed for ${inspectionId}:`, err);
        });

      return NextResponse.json({
        success: true,
        transitionId: result.transitionId,
        completedAt: result.completedAt,
      });
    } catch (err) {
      // A concurrent change rolled back the close. The user can refresh and retry.
      if (err instanceof ClaimProgressMirrorConflict || isCloseConflict(err)) {
        const response = apiError(request, {
          code: "CONFLICT",
          message: "This job changed. Refresh and try again.",
          status: 409,
        });
        response.headers.set("X-RestoreAssist-Idempotency-No-Cache", "true");
        return response;
      }
      return fromException(request, err, { stage: "close" });
    }
  });
}
