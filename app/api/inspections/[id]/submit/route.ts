import { randomUUID } from "node:crypto";
import { after, NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { classifyInspection } from "@/lib/nir-classification-engine";
import {
  findTechnicianClassification,
  persistInspectionClassification,
} from "@/lib/nir-classification-persist";
import {
  getBuildingCodeRequirements,
  checkBuildingCodeTriggers,
} from "@/lib/nir-building-codes";
import { suggestScopeItems } from "@/lib/scope-suggestions";
import { lockForPricing } from "@/lib/estimate-lock";
import {
  estimateCosts,
  resolveInspectionRates,
} from "@/lib/nir-cost-estimation";
import { isBlockedResult } from "@/lib/pricing/blocked-line";
import { buildEstimateLines } from "@/lib/estimate-lines";
import { validateTieredCompletion } from "@/lib/nir-tiered-completion";
import { checkMakeSafeGate } from "@/lib/compliance/make-safe-gate";
import {
  checkFireSubmitGate,
  claimSubmitWithFireGate,
} from "@/lib/voice/fire-smoke/server";
import { ensureMakeSafeSeeded } from "@/lib/compliance/seed-make-safe";
import { checkScopeVariationGate } from "@/lib/compliance/scope-variation-gate";
import { checkNzMoistureGate } from "@/lib/compliance/nz-moisture-gate";
import { checkSafeworkGate } from "@/lib/compliance/safework-notification-gate";
import { checkNzbsGate } from "@/lib/compliance/nzbs-compliance-gate";
import { detectMoistureTrendAnomalies } from "@/lib/compliance/moisture-trend-anomaly";
import { detectDuplicateJob } from "@/lib/compliance/duplicate-detector";
import { withIdempotency } from "@/lib/idempotency";
import { assertInspectionAssignedWrite } from "@/lib/auth/assert-tenancy";
import { createNotification } from "@/lib/notifications";
import { onNextAction } from "@/lib/lifecycle/subscribers/next-action";
import { scheduleZohoInspectionPush } from "@/lib/integrations/zoho/queue";
import { validateSubmissionPayload } from "@/lib/services/inspection/validate-submission";
import { apiError, fromException } from "@/lib/api-errors";
import { recordFirstReportSaved } from "@/lib/analytics/first-report-saved";
import { normalizeClaimType } from "@/lib/evidence/claim-type";
import { validateSubmission } from "@/lib/evidence/submission-gate";
import {
  FILE_EVIDENCE_STATUS_SELECT,
  rejectedOnlyFileUrls,
  withoutRejectedPhotographs,
} from "@/lib/evidence/countable-evidence";
import { resolveAreaSqm } from "@/lib/units";
import { InspectionStatus } from "@prisma/client";
import { notifyClientStepChange } from "@/lib/pulse/notify-client-change";
import { notifyOfficeOfSubmittedVisit } from "@/lib/office-notice/submit-notice";
import { attendanceDateFromVisits } from "@/lib/site-visits/attendance-date";
import { DRYING_READING_SELECT, type DryingReading } from "@/lib/drying-goal/evidence";
import { currentReadings, wettestPerSurface } from "@/lib/moisture/current-readings";
import { linkedReadingsAreaConflict, readingMatchesArea, unlinkedReadingsAreaAmbiguity } from "@/lib/moisture/reading-room-join";

// POST - Submit inspection for processing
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

  // RA-1266: submit is a terminal transition — retry triggers duplicate
  // classification, cost estimation, and downstream processing runs.
  return withIdempotency(request, userId, async () => {
    try {
      // RA-1711 batch 5 — adopt shared tenancy helper. Workspace techs
      // submit inspections from the field; admins audit. CAS at the
      // status-DRAFT update below still serialises concurrent submits.
      // RA-7721: the technician the owner assigned may submit too; the CAS
      // below re-checks that assignment inside the write.
      const tenancy = await assertInspectionAssignedWrite(session, id);
      if (!tenancy.ok) {
        return NextResponse.json(
          { error: tenancy.reason },
          { status: tenancy.status },
        );
      }

      const inspection = await prisma.inspection.findUnique({
        where: { id },
        include: {
          environmentalData: {
            select: {
              id: true,
              ambientTemperature: true,
              humidityLevel: true,
              dewPoint: true,
              airCirculation: true,
            },
          },
          moistureReadings: {
            // RA-8388: a retired reading (invalidatedAt set) is a corrected
            // mistake. It must not feed the area checks, the "at least one
            // reading" check, classification or the building-code check.
            // Same rule as the PDF route.
            // The workflow's five-reading count is taken from evidence
            // items; lib/evidence/countable-evidence.ts leaves a retired
            // reading's record out of that count.
            where: { invalidatedAt: null },
            select: {
              ...DRYING_READING_SELECT,
              sketchRoom: { select: { id: true, name: true, floorNumber: true } },
            },
          },
          affectedAreas: {
            select: {
              id: true,
              roomZoneId: true,
              affectedAreaSqm: true,
              affectedSquareFootage: true,
              waterSource: true,
              timeSinceLoss: true,
              category: true,
              class: true,
              roomId: true,
            },
          },
          // Only `.length` is read by validateTieredCompletion.
          scopeItems: { select: { id: true } },
          // `.length` plus per-stage coverage (RA-7003) are read by
          // validateTieredCompletion.
          // `url` is read only to match a photograph to its evidence
          // record (RA-8388, below); it is never returned.
          photos: { select: { id: true, photoStage: true, url: true } },
          evidenceItems: FILE_EVIDENCE_STATUS_SELECT,
          // RA-8498: an open site visit (started, not submitted) blocks the
          // job's submit, below. Only whether one exists is read.
          siteVisits: {
            where: { submittedAt: null },
            select: { visitNumber: true },
            orderBy: { visitNumber: "asc" },
            take: 1,
          },
        },
      });

      if (!inspection) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Inspection not found",
          status: 404,
        });
      }

      // RA-8388: a photograph whose only evidence record is REJECTED does
      // not count. Applied once, here, so every check below reads the same
      // list. lib/evidence/countable-evidence.ts owns the rule.
      inspection.photos = withoutRejectedPhotographs(
        inspection.photos ?? [],
        rejectedOnlyFileUrls(inspection.evidenceItems ?? []),
      );

      // A linked drawing room needs its own affected-area identity. Zero
      // matches silently omits it; duplicate labels count it twice, while
      // two drawn rooms sharing a label merge separate physical rooms.
      // Unlinked readings remain inspection-wide, while validation below
      // handles no-area drafts.
      if (linkedReadingsAreaConflict(
        inspection.moistureReadings,
        inspection.affectedAreas,
      )) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Each drawn room with linked moisture readings must match its own affected area",
          status: 422,
        });
      }

      if (unlinkedReadingsAreaAmbiguity(
        inspection.moistureReadings,
        inspection.affectedAreas,
      )) {
        return apiError(request, {
          code: "VALIDATION",
          message: "A location-only moisture reading may refer to a renamed affected area",
          status: 422,
        });
      }

      // ── Service-layer submission gate (Task 8 / Runtime Reconciliation) ───────
      // Pure, fast precondition check before the heavier tiered/compliance gates.
      // The validator only inspects `.length` and `.status`; the interface
      // declares only `{ id }` per item to make that read-surface explicit.
      const validation = validateSubmissionPayload({
        id: inspection.id,
        status: inspection.status,
        affectedAreas: (inspection.affectedAreas ?? []).map((a) => ({
          id: a.id,
        })),
        moistureReadings: (inspection.moistureReadings ?? []).map((m) => ({
          id: m.id,
        })),
        photos: (inspection.photos ?? []).map((p) => ({ id: p.id })),
      });
      if (!validation.ok) {
        const status = validation.reason === "INVALID_STATUS" ? 409 : 422;
        return NextResponse.json(
          { error: validation.reason, detail: validation.detail },
          { status },
        );
      }

      // ── Tiered completion validation ───────────────────────────────────────────
      // CRITICAL fields block submission. SUPPLEMENTARY fields are flagged in the
      // audit log and returned to the caller but do NOT block submission.
      // This implements the field-reality spec requirement: a partial record in
      // emergency conditions is better than no record at all.
      // Source: lib/nir-field-reality-spec.ts → PHYSICAL_UX_REQUIREMENTS.tieredCompletion
      // RA-9304: with no typed inspection date, the arrival recorded on a site
      // visit is the attendance. Still refused when neither exists.
      const visitAttendanceDate = inspection.inspectionDate
        ? null
        : await attendanceDateFromVisits(id, inspection.userId);

      const tieredResult = validateTieredCompletion({
        propertyAddress: inspection.propertyAddress,
        propertyPostcode: inspection.propertyPostcode,
        inspectionDate: inspection.inspectionDate ?? visitAttendanceDate,
        affectedAreas: inspection.affectedAreas,
        photos: inspection.photos,
        environmentalData: inspection.environmentalData,
        moistureReadings: inspection.moistureReadings,
        scopeItems: inspection.scopeItems,
        affectedAreasWithSource: inspection.affectedAreas.map(
          (a: { waterSource?: string | null }) => ({
            waterSource: a.waterSource,
          }),
        ),
      });

      if (!tieredResult.canSubmit) {
        return NextResponse.json(
          {
            error: "Inspection cannot be submitted — critical fields missing",
            summary: tieredResult.summary,
            missingCritical: tieredResult.missingCritical.map((f) => ({
              field: f.fieldName,
              label: f.label,
              clauseRef: f.clauseRef,
              rationale: f.rationale,
            })),
          },
          { status: 400 },
        );
      }

      // ── Fire and smoke Voice Copilot walkthrough gate ─────────────────────────
      // A walkthrough that has started must be complete and signed by the
      // technician. Keyed on the walkthrough, not claimType, which later
      // assessment routes overwrite (lib/voice/fire-smoke/server.ts).
      // Runs before every write below, so a refusal leaves no side effects.
      const fireGate = await checkFireSubmitGate({
        id,
        claimType: inspection.claimType,
        propertyCountry: inspection.propertyCountry,
        propertyPostcode: inspection.propertyPostcode,
      });
      if (fireGate.blocked) {
        return NextResponse.json(fireGate.body, { status: fireGate.status });
      }

      // ── RA-8498 (DRC S5): an open site visit blocks the job's submit ─────────
      // A visit records arrival, departure, who was on site, the front photo
      // and the equipment outcome; lib/site-visits/visit-gate.ts decides when
      // it is complete. A job with no visits, or only submitted ones, is not
      // affected. Runs before every write below, so a refusal leaves no side
      // effects. A visit started after this read bumps the job's updatedAt,
      // so the CAS below then refuses instead of submitting past it.
      const openVisit = inspection.siteVisits?.[0];
      if (openVisit) {
        return apiError(request, {
          code: "VALIDATION",
          message: `Visit ${openVisit.visitNumber} is still open. Submit the visit (arrival, departure, who was on site, front photo, equipment) before submitting the job.`,
          status: 422,
          fields: { siteVisit: "SITE_VISIT_OPEN" },
          stage: "site-visit-open",
        });
      }

      // ── CLAIM-003 auto-detection ────────────────────────────────────────────
      // If the inspection was previously processed (status != DRAFT), this submission
      // represents a re-inspection event. Record it automatically so no admin action
      // is needed to collect CLAIM-003 pilot data.
      const isReInspection = inspection.status !== "DRAFT";
      try {
        await prisma.pilotObservation.create({
          data: {
            claimId: "CLAIM-003",
            observationType: "reinspection_event",
            value: isReInspection ? 1 : 0, // 1 = re-inspection required, 0 = first submission
            group: "nir",
            inspectionId: id,
            recordedByUserId: userId,
            context: {
              previousStatus: inspection.status,
              derivedFrom: "submit_route_auto_detection",
            },
            notes: isReInspection
              ? `Re-submission detected: inspection was previously in status ${inspection.status}`
              : "First submission — no re-inspection required",
          },
        });
      } catch (pilotError) {
        // Pilot observation failure must never block submission
        console.warn(
          "CLAIM-003 auto-detection failed (non-blocking):",
          pilotError,
        );
      }

      // ── RA-1136a: Make-Safe gate ────────────────────────────────────────────────
      // General Insurance Code of Practice 2020 · AS/NZS 1170.0 · WHS Regulations 2011
      // All applicable hazard-control actions must be completed before submission.
      // Seed N/A placeholders when intake never created rows (otherwise every
      // new-inspection submit 422s with five "missing" blockers).
      await ensureMakeSafeSeeded(id, inspection.claimType ?? null);
      const makeSafeResult = await checkMakeSafeGate(id, inspection.claimType);
      if (!makeSafeResult.canSubmit) {
        return NextResponse.json(
          {
            error:
              makeSafeResult.reason ??
              "Stabilisation checklist incomplete — required per ANSI/IICRC S500:2021",
            blockers: makeSafeResult.blockers,
          },
          { status: 422 },
        );
      }

      // ── RA-1136b: Scope Variation compliance gate ──────────────────────────────
      // Block submission if any scope variations are still PENDING approval.
      // Insurer approval practice for scope variations (not a Code clause).
      const variationGate = await checkScopeVariationGate(id);
      if (!variationGate.canSubmit) {
        return NextResponse.json(
          {
            error: "Scope variations pending approval",
            blockers: variationGate.blockers,
          },
          { status: 422 },
        );
      }

      // ── RA-1136c: AS/NZS 4849.1 moisture advisory ──────────────────────────────
      // WARN-ONLY — does not block submission.
      const moistureResult = await checkNzMoistureGate(id);

      // ── RA-1136d: SafeWork notification trigger ─────────────────────────────────
      // WARN-ONLY — surfaces actionable regulator notifications in the response.
      const safeworkResult = await checkSafeworkGate(id);

      // ── RA-1131: Moisture trend anomaly detection ───────────────────────────────
      // WARN-ONLY — flags plateau / rising / stuck-high patterns for early warning
      // of hidden moisture sources, HVAC faults, and imminent mould risk.
      // Per IICRC S500:2021 moisture monitoring concern zone (>20% on Day 3+).
      const moistureTrendResult = await detectMoistureTrendAnomalies(id);

      const duplicateCheck = await detectDuplicateJob(id);

      // ── RA-1136e: NZBS E2/E3 compliance (NZ only) ──────────────────────────────
      // BLOCKING for NZ-jurisdiction inspections; no-op for AU (pending RA-1120).
      const nzbsGate = await checkNzbsGate(id);
      if (!nzbsGate.canSubmit) {
        return NextResponse.json(
          {
            error: "NZBS clauses not addressed",
            blockers: nzbsGate.blockers,
            requiredClauses: nzbsGate.requiredClauses,
          },
          { status: 422 },
        );
      }

      // Atomic CAS — ensures only one concurrent submit wins; prevents duplicate child record creation
      // CAS no longer scopes by userId — tenancy is verified above by
      // assertInspectionTenancy, which permits owner OR workspace-member
      // OR admin. Status-DRAFT predicate still serialises submits.
      // `updatedAt` pins the row submit validated above: a draft save that
      // committed in between bumps it, so stale children cannot be submitted.
      // The fire gate is read again inside the claim's transaction, after
      // the claim holds the row lock that every fire write also takes, so a
      // fire edit cannot slip in between the gate and the claim.
      // RA-8503: kept so the office notice is keyed to this exact submit.
      const submittedAt = new Date();
      const submitGuard = await claimSubmitWithFireGate(
        prisma,
        {
          id,
          claimType: inspection.claimType,
          propertyCountry: inspection.propertyCountry,
          propertyPostcode: inspection.propertyPostcode,
        },
        (tx) =>
          tx.inspection.updateMany({
            where: {
              ...tenancy.data.inspectionManyWhere,
              status: "DRAFT",
              updatedAt: inspection.updatedAt,
            },
            data: {
              status: "SUBMITTED",
              submittedAt,
              ...(visitAttendanceDate
                ? { inspectionDate: visitAttendanceDate }
                : {}),
            },
          }),
      );
      if (submitGuard.fireBlock) {
        return NextResponse.json(submitGuard.fireBlock.body, {
          status: submitGuard.fireBlock.status ?? 422,
        });
      }
      // P1 #11.1 — fire-and-forget next-action nudge (CLAUDE.md rule #13).
      if (submitGuard.count > 0) {
        void onNextAction(id, InspectionStatus.SUBMITTED).catch((err) =>
          console.error("[next-action] SUBMITTED nudge failed:", err),
        );
        scheduleZohoInspectionPush(id);
        // RA-8503: tell the office the visit is complete. Only the winning
        // CAS reaches here, so a retry or a lost race tells nobody; the email
        // is also claimed once in the delivery ledger. At most once, never
        // blocks the response, and after() keeps the work alive past it.
        // RA-8525: the notice starts INSIDE the after() callback, as the
        // booking notice does (RA-8497), never as a promise already running.
        const submitterName = session.user.name ?? null;
        const runOfficeNotice = () =>
          notifyOfficeOfSubmittedVisit({
            inspectionId: id,
            submittedAt,
            submitterName,
          }).catch((err) =>
            console.error("[office-notice] submit notice failed:", err),
          );
        try {
          after(runOfficeNotice);
        } catch {
          // Outside a request scope after() throws; send without it.
          void runOfficeNotice();
        }
      }
      if (submitGuard.count === 0) {
        return apiError(request, {
          code: "CONFLICT",
          message:
            "Inspection changed or was already submitted; reload it and submit again.",
          status: 409,
        });
      }

      // RA-7622 — a submitted inspection is the inspection flow's saved
      // report: first_report_saved (first-time only, AFTER the CAS lands).
      // Not on POST /api/inspections, which auto-creates a draft as the
      // address is typed.
      // RA-7721 / D1: activation describes the business, so it is credited to
      // the job's owner even when the assigned technician submits.
      await recordFirstReportSaved(inspection.userId, {
        inspectionId: id,
        reportId: inspection.reportId ?? null,
      });

      // RA-7052: "after" completeness snapshot for this inspection. Genuinely
      // fire-and-forget (mirrors the onNextAction nudge above) so it never
      // delays the submit response. Targets only the single most-recent
      // still-open session — stamping every open session would clobber each
      // one's endedAt and corrupt the per-session before/after delta. No open
      // session is a no-op, not an error.
      const claimType = normalizeClaimType(inspection.claimType);
      if (claimType) {
        void (async () => {
          const validation = await validateSubmission(id, claimType);
          const openSession = await prisma.liveTeacherSession.findFirst({
            where: { inspectionId: id, finalCompletionPct: null },
            orderBy: { startedAt: "desc" },
            select: { id: true },
          });
          if (openSession) {
            await prisma.liveTeacherSession.update({
              where: { id: openSession.id },
              data: {
                finalCompletionPct: validation.completionPercentage,
                endedAt: new Date(),
              },
            });
          }
        })().catch((snapshotError) =>
          console.error(
            "[submit] final-completeness snapshot failed (non-blocking):",
            snapshotError,
          ),
        );
      }

      // Create audit log — includes supplementary field gaps for follow-up tracking
      const auditNotes = [
        "Inspection submitted for processing",
        ...(tieredResult.missingSupplementary.length > 0
          ? [
              `SUPPLEMENTARY FIELDS ABSENT: ${tieredResult.missingSupplementary.map((f) => f.label).join(", ")}`,
            ]
          : []),
        ...(tieredResult.warnings.length > 0
          ? tieredResult.warnings.map((w) => `WARNING: ${w}`)
          : []),
      ].join(" | ");

      await prisma.auditLog.create({
        data: {
          inspectionId: id,
          action: auditNotes,
          entityType: "Inspection",
          entityId: id,
          userId: userId,
        },
      });

      // Process classification, scope determination, and cost estimation.
      // Only run if enough data is present — supplementary gaps may limit processing.
      // In production, this should be done asynchronously via a queue.
      // RA-7721 / D1: pricing and processing use the owner's configuration.
      // RA-7893: the linked report is synced only once the inspection holds
      // an estimate. A refused price (business not proven) or a processing
      // error leaves it unpriced, and syncing would push empty amounts.
      let estimated = false;
      let refused = false;
      try {
        const outcome = await processInspectionComplete(
          id,
          inspection,
          inspection.userId,
        );
        estimated = "costEstimate" in outcome;
        refused = !estimated;
      } catch (error) {
        console.error("Error processing inspection:", error);
        // Don't fail the submission, but log the error
        // In production, would retry via queue
      }

      // After processing, so the client gets one email for where the job
      // landed rather than one per internal status it passed through.
      void notifyClientStepChange({ inspectionId: id, fromStatus: "DRAFT" });

      // After successful submit — trigger integration sync (non-blocking)
      // Only fires if the inspection is linked to a Report (reportId is nullable).
      // RA-7721 / D2: the sync forwards the SUBMITTER's cookie and refuses
      // anyone but the report's author, so for the assigned technician it
      // would fail silently. Skip it with a trace; syncing on the owner's
      // behalf is follow-up work.
      if (inspection.reportId && tenancy.data.viaAssignment) {
        console.warn("[nir-sync.skipped_assignee_submit]", {
          inspectionId: id,
          userId,
          reportId: inspection.reportId,
        });
      } else if (inspection.reportId && !estimated) {
        console.warn("[nir-sync.skipped_unpriced]", {
          inspectionId: id,
          reportId: inspection.reportId,
        });
      } else if (inspection.reportId) {
        try {
          const syncPayload = { reportId: inspection.reportId };
          // Fire-and-forget: don't await, don't fail the submit if sync fails
          fetch(`${process.env.NEXTAUTH_URL}/api/integrations/nir-sync`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Cookie: request.headers.get("cookie") || "",
            },
            body: JSON.stringify(syncPayload),
          })
            .then(syncProblems, (err) => {
              console.error("[NIR Sync] Auto-trigger failed:", err);
              return ["The connected systems couldn't be reached. Look whether the job is there before syncing it again."];
            })
            .then(async (problems) => {
              if (problems.length === 0) return;
              await createNotification({
                userId,
                type: "WARNING",
                title: "A job didn't fully reach a connected system",
                message: problems.join(" "),
                link: `/dashboard/inspections/${id}`,
              });
            })
            .catch((err) =>
              console.error("[NIR Sync] Problem not reported:", err),
            );
        } catch (syncErr) {
          console.error(
            "[NIR Sync] Could not trigger integration sync:",
            syncErr,
          );
        }
      }

      // Processing is over by now, so this says where it ended.
      const reached = estimated
        ? "ESTIMATED"
        : refused
          ? "SCOPED"
          : ((await prisma.inspection.findUnique({ where: { id }, select: { status: true } }))?.status ?? "SUBMITTED");
      return NextResponse.json({
        message: estimated
          ? "Inspection submitted. The scope and cost estimate are ready."
          : refused
            ? "Inspection submitted. The scope is ready, but it couldn't be priced. Generate the estimate from the job page to see what is missing."
            : "Inspection submitted, but the scope and cost estimate couldn't be finished. Generate them from the job page.",
        inspectionId: id,
        status: reached,
        // Surface supplementary gaps and warnings to the caller (mobile app shows follow-up prompts)
        ...(tieredResult.missingSupplementary.length > 0 && {
          missingSupplementary: tieredResult.missingSupplementary.map((f) => ({
            field: f.fieldName,
            label: f.label,
            clauseRef: f.clauseRef,
          })),
        }),
        ...(tieredResult.warnings.length > 0 && {
          warnings: tieredResult.warnings,
        }),
        // RA-1136c: AS/NZS 4849.1 moisture advisories (warn-only)
        ...(moistureResult.warnings.length > 0 && {
          moistureWarnings: moistureResult.warnings,
        }),
        // RA-1136d: SafeWork regulator notifications (warn-only)
        ...(safeworkResult.notifications.length > 0 && {
          safeworkNotifications: safeworkResult.notifications,
        }),
        // RA-1131: Moisture trend anomalies (warn-only)
        ...(moistureTrendResult.hasAnomalies && {
          moistureTrendAnomalies: moistureTrendResult.anomalies.map((a) => ({
            location: a.location,
            severity: a.severity,
            message: a.message,
          })),
        }),
        ...(duplicateCheck.hasDuplicates && {
          duplicateCandidates: duplicateCheck.candidates,
          mergeSuggestion: duplicateCheck.mergeSuggestion,
        }),
      });
    } catch (error) {
      return fromException(request, error, { stage: "submit" });
    }
  });
}

/** What the person who submitted has to know of the sync's answer, if anything. */
async function syncProblems(res: Response): Promise<string[]> {
  const body = (await res.json().catch(() => null)) as {
    error?: string | { message?: string };
    message?: string;
    results?: Array<{ provider?: string; error?: string; warning?: string }>;
  } | null;
  if (!res.ok || !body) {
    console.error("[NIR Sync] Auto-trigger refused:", res.status);
    const reason = typeof body?.error === "string" ? body.error : body?.error?.message ?? body?.message;
    // A fault of ours comes with words nobody outside can use.
    return [
      reason && res.status < 500
        ? `This job wasn't sent to your connected systems. ${reason}`
        : "This job may not have reached your connected systems. Look there before syncing it again.",
    ];
  }
  // It answers for each system, so a job that one of them refused, left out or
  // took only in part is still an answer of 200.
  return (body.results ?? []).flatMap((r) =>
    [...new Set([r.warning, r.error])]
      .filter((text): text is string => Boolean(text))
      .map((text) => (r.provider ? `${SYSTEM_NAMES[r.provider] ?? r.provider}: ${text}` : text)),
  );
}

const SYSTEM_NAMES: Record<string, string> = {
  XERO: "Xero", QUICKBOOKS: "QuickBooks", MYOB: "MYOB", SERVICEM8: "ServiceM8",
};

// Process complete inspection: classification, scope determination, and cost estimation
async function processInspectionComplete(
  inspectionId: string,
  inspection: any,
  inspectionOwnerId: string,
) {
  // Update status to PROCESSING
  await prisma.inspection.update({
    where: { id: inspectionId },
    data: { status: "PROCESSING", processedAt: new Date() },
  });

  // Step 1: Get building code requirements
  const buildingCodeRequirements = await getBuildingCodeRequirements(
    inspection.propertyPostcode,
  );

  // Step 2: Classify. The same function the Review & Submit preview calls
  // (RA-7709), so what the technician was shown is what is saved. A manual
  // override is only the technician's own saved choice (a Classification row
  // with reviewedBy, written by the draft save or the job-page classification
  // tab) — never a WaterDamageClassification row another screen left behind.
  const technicianChoice = await findTechnicianClassification(
    prisma,
    inspectionId,
  );
  const result = classifyInspection({
    affectedAreas: inspection.affectedAreas.map((area: any) => ({
      roomZoneId: area.roomZoneId,
      areaSqm: resolveAreaSqm(area),
      waterSource: area.waterSource,
      timeSinceLoss: area.timeSinceLoss,
    })),
    moistureReadings: inspection.moistureReadings,
    environmentalData: inspection.environmentalData,
    manual: technicianChoice,
  });
  const primaryCategory = result.category;
  const primaryClass = result.class;

  // Update each affected area with its classification
  for (const [index, area] of inspection.affectedAreas.entries()) {
    await prisma.affectedArea.update({
      where: { id: area.id },
      data: {
        category: result.areas[index].category,
        class: result.areas[index].class,
      },
    });
  }

  // Save the inspection's one classification row — a retry updates it.
  let savedClassification = null;
  if (result.areas.length > 0) {
    const areaInputs = result.areas.map((a) => ({
      roomZoneId: a.roomZoneId,
      category: a.category,
      class: a.class,
      waterSource: a.input.waterSource,
      affectedSquareFootage: a.input.affectedSquareFootage,
      moistureReadings: a.input.moistureReadings,
      timeSinceLoss: a.input.timeSinceLoss,
    }));
    const [first] = areaInputs;
    savedClassification = await prisma.$transaction((tx) =>
      persistInspectionClassification(tx, inspectionId, {
        category: result.category,
        class: result.class,
        justification: technicianChoice?.justification ?? result.justification,
        standardReference:
          technicianChoice?.standardReference ?? result.standardReference,
        confidence: technicianChoice?.confidence ?? result.confidence,
        inputData: JSON.stringify({
          waterSource: first.waterSource,
          affectedSquareFootage: first.affectedSquareFootage,
          moistureReadings: first.moistureReadings,
          timeSinceLoss: first.timeSinceLoss,
          areas: areaInputs,
          manualOverride: result.manualOverride,
        }),
        isFinal: true,
        reviewedBy: technicianChoice?.reviewedBy ?? null,
      }),
    );
  }

  // Update status to CLASSIFIED
  await prisma.inspection.update({
    where: { id: inspectionId },
    data: { status: "CLASSIFIED" },
  });
  // P1 #11.1 — fire-and-forget next-action nudge.
  void onNextAction(inspectionId, InspectionStatus.CLASSIFIED).catch((err) =>
    console.error("[next-action] CLASSIFIED nudge failed:", err),
  );

  // Step 3: Check building code triggers
  // Only material readings count: never a reference, humidity or temperature.
  const points = currentReadings(inspection.moistureReadings as DryingReading[]);
  const maxMoisture = Math.max(...points.map(({ row }) => row.moistureLevel), 0);

  const hasDrywall = points.some(
    ({ row: r }) =>
      r.surfaceType?.toLowerCase().includes("drywall") ||
      r.surfaceType?.toLowerCase().includes("gyprock"),
  );

  const buildingCodeTriggers = buildingCodeRequirements
    ? checkBuildingCodeTriggers(buildingCodeRequirements, {
        maxMoistureLevel: maxMoisture,
        hasDrywall,
        hasStructuralMaterials: true,
        daysSinceLoss: inspection.affectedAreas[0]?.timeSinceLoss
          ? Math.floor(inspection.affectedAreas[0].timeSinceLoss / 24)
          : undefined,
      })
    : null;

  // Step 4: Determine scope items, other than those on the job already
  const scopeInput = {
    category: primaryCategory,
    class: primaryClass,
    waterSource: inspection.affectedAreas[0]?.waterSource || "Clean Water",
    affectedAreas: inspection.affectedAreas.map((area: any) => {
      return {
        id: area.id as string,
        roomId: area.roomId as string | null | undefined,
        roomZoneId: area.roomZoneId,
        // determineScopeItems treats this field as m² (Australian metric).
        affectedSquareFootage: resolveAreaSqm(area),
        // Every wet material in the room, or the wettest one's work is all
        // that gets scoped.
        materials: wettestPerSurface(points.filter(({ row }) => readingMatchesArea(row, area))),
      };
    }),
    buildingCodeRequirements: buildingCodeRequirements || undefined,
    buildingCodeTriggers: buildingCodeTriggers || undefined,
    environmentalData: inspection.environmentalData,
  };
  const scopeItems = await prisma.$transaction(async (tx) => {
    await lockForPricing(tx, inspectionId);
    const existing = await tx.scopeItem.findMany({
      where: { inspectionId },
      select: {
        itemType: true, quantity: true, isSelected: true, areaId: true, roomId: true,
        sketchRoom: { select: { name: true } },
      },
    });
    // Each gets its id here, so the cost worked out for it below can name it.
    const suggested = suggestScopeItems(scopeInput, existing).map((scopeItem) => ({
      ...scopeItem,
      id: randomUUID(),
    }));
    // One batched write instead of N sequential creates.
    await tx.scopeItem.createMany({
      data: suggested.map((scopeItem) => ({
        id: scopeItem.id,
        inspectionId,
        itemType: scopeItem.itemType,
        description: scopeItem.description,
        justification: scopeItem.justification,
        // RA-7609: persist the reference determineScopeItems already computed.
        // Do not compose a new citation here (check:standards).
        clauseRef: scopeItem.clauseRefs?.[0] ?? null,
        quantity: scopeItem.quantity || null,
        unit: scopeItem.unit || null,
        specification: scopeItem.specification || null,
        autoDetermined: true,
        isRequired: scopeItem.isRequired,
        isSelected: true,
      })),
    });
    return suggested;
  });

  // Update status to SCOPED
  await prisma.inspection.update({
    where: { id: inspectionId },
    data: { status: "SCOPED" },
  });
  // P1 #11.1 — fire-and-forget next-action nudge.
  void onNextAction(inspectionId, InspectionStatus.SCOPED).catch((err) =>
    console.error("[next-action] SCOPED nudge failed:", err),
  );

  // Step 5: Estimate costs at the pricing of the business the inspection
  // belongs to (RA-7893). Falls back to NRPG midpoints if none saved. If
  // that business cannot be proven, nothing is priced: the inspection stays
  // SCOPED rather than being estimated on the wrong rates.
  const pricing = await resolveInspectionRates(
    inspectionOwnerId,
    inspection.createdAt,
  );
  if (!pricing.ok) {
    console.warn(
      `[submit] ${inspectionId}: business could not be confirmed; cost estimate skipped`,
    );
    return { pricingRefused: true as const };
  }
  // Everything selected on the job is priced, as it is when the estimate is
  // generated from the job page: work the technician added before submitting
  // is part of the scope too.
  // The scope is read, priced and saved while nobody else prices this job, so
  // an estimate generated on the job page at the same moment isn't added to.
  const costEstimate = await prisma.$transaction(async (tx) => {
    await lockForPricing(tx, inspectionId);
    const estimate = await estimateCosts(
      await tx.scopeItem.findMany({
        where: { inspectionId, isSelected: true },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      }),
      buildingCodeRequirements?.state,
      pricing.rates,
      null,
    );
    if (isBlockedResult(estimate)) return estimate;
    // Rows built by the shared line helper (RA-7708). They take the place of an
    // estimate made before submitting, which priced some of the same work.
    await tx.costEstimate.deleteMany({
      // The project manager's charge is the business's own line, not a price.
      where: { inspectionId, OR: [{ lineKind: null }, { lineKind: { not: "SPM" } }] },
    });
    await tx.costEstimate.createMany({
      data: buildEstimateLines(estimate).map((line) => ({
        inspectionId,
        ...line,
      })),
    });
    return estimate;
  });
  // RA-8281 (B2): a line whose price-list rate is not set blocks the
  // estimate. Nothing is saved, so the inspection stays SCOPED, the same as
  // unproven pricing. The blocked lines are shown when the contractor
  // generates the estimate from the inspection page. Never estimated at $0.
  if (isBlockedResult(costEstimate)) {
    console.warn(
      `[submit] ${inspectionId}: ${costEstimate.totalNote} (${costEstimate.missing
        .map((m) => m.field)
        .join(", ")})`,
    );
    return { pricingRefused: true as const };
  }

  // Update status to ESTIMATED — terminal state of the AI submit
  // pipeline. Promotion to the COMPLETED terminal state is owned by
  // the explicit user CloseJobPrompt flow (SP-A close gate, S500:2021
  // §5.3 Editability invariant); auto-promoting here races the user's
  // close action and strips editability before they confirm. Do NOT
  // re-introduce a terminal-state write in this route — guarded by
  // app/api/inspections/[id]/submit/__tests__/no-auto-complete.test.ts.
  await prisma.inspection.update({
    where: { id: inspectionId },
    data: { status: "ESTIMATED" },
  });
  // P1 #11.1 — fire-and-forget next-action nudge.
  void onNextAction(inspectionId, InspectionStatus.ESTIMATED).catch((err) =>
    console.error("[next-action] ESTIMATED nudge failed:", err),
  );

  return {
    classification: savedClassification,
    scopeItems,
    costEstimate,
  };
}
