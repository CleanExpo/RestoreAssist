/**
 * Progress service layer — the one orchestrator that calls into the state
 * machine, runs guards, writes the immutable audit log, and fires
 * integration fan-out.
 *
 * Board reference: .claude/board-2026-04-18/05-software-architect.md §3-§5
 *
 * Design rules (Board M-4 foundational principles):
 *   - Append-only audit log — never UPDATE / DELETE a ProgressTransition row
 *   - Optimistic locking via ClaimProgress.version — reject stale writes
 *   - Integration fan-out is fire-and-forget on the success path
 *   - All errors return typed results; no throws across the service boundary
 */

import crypto from "crypto";
import { prisma } from "@/lib/prisma";
import { Prisma } from "@prisma/client";
import type {
  ClaimProgress,
  ClaimState,
  ProgressTransition,
} from "@prisma/client";
import {
  TRANSITION_KEYS,
  type TransitionKey,
  nextState,
  isValidTransition,
} from "./state-machine";
import {
  canPerformTransition,
  canRead,
  type ProgressRole,
} from "./permissions";
import {
  recordEvidenceMissing,
  recordTransitionAttempt,
  recordTransitionBlocked,
  recordTransitionSuccess,
} from "@/lib/telemetry/progress";
import type { GuardContext, GuardResult } from "./guards/types";
import { classifyGaps } from "./gate-policy";
import { isCloseConflict, lockCloseEvidence } from "./lock-close-evidence";
import { lockInspectionIncidents } from "@/lib/whs/incident-lock";
import { holdDryingReadings } from "@/lib/drying-goal/evidence";
import {
  assertInspectionTenancy,
  assertReportTenancy,
} from "@/lib/auth/assert-tenancy";

// ─── Types ────────────────────────────────────────────────────────────────────

export type ServiceResult<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      code:
        | "NOT_FOUND"
        | "FORBIDDEN"
        | "INVALID_TRANSITION"
        | "STALE_VERSION"
        | "GUARD_FAILED"
        | "ALREADY_EXISTS"
        | "INTERNAL";
      message: string;
      financial?: boolean;
    };

export interface InitArgs {
  reportId: string;
  actorUserId: string;
  actorRole: ProgressRole;
  actorName: string;
  inspectionId?: string | null;
}

export interface TransitionArgs {
  reportId: string;
  key: TransitionKey;
  actorUserId: string;
  actorRole: ProgressRole;
  actorName: string;
  actorIp?: string | null;
  note?: string | null;
  /** Expected ClaimProgress.version — if stale, transition rejected. */
  expectedVersion?: number;
}

// ─── Ownership / tenancy ────────────────────────────────────────────────────

/**
 * Multi-tenant ownership gate (RA-1828 IDOR fix).
 *
 * The Progress routes authenticate the caller and resolve their *role*, but
 * the role only governs WHAT a role may do — it never bound the caller to a
 * *specific* report. Because `claimProgress.findUnique({ where: { reportId } })`
 * is keyed purely on the URL-supplied `reportId`, any authenticated user could
 * read or transition another tenant's claim by guessing/leaking a reportId.
 *
 * This function adds the missing WHICH-report dimension. The rule is exactly
 * `assertReportTenancy`'s, and is delegated to it so there is one place to
 * change it: the report owner, or an ADMIN — per the database — of the owner's
 * own organisation. RestoreAssist staff are no exception (RA-9330).
 *
 * RA-7628: `actorRole` is deliberately NOT consulted. It was a global ADMIN
 * bypass, and every firm that self-registers is ADMIN of its own account, so
 * any business's admin could reach any other business's claim. The role also
 * arrives from the JWT, which survives a demotion.
 *
 * Denial returns NOT_FOUND (mapped to HTTP 404 by callers) rather than
 * FORBIDDEN so we don't leak the existence of another tenant's report — this
 * matches the canonical owner-scoped read in app/api/reports/[id]/route.ts.
 *
 * Returns the report's id on success so callers can avoid a second lookup.
 */
export async function assertReportOwnership(
  reportId: string,
  actorUserId: string,
  _actorRole: ProgressRole,
): Promise<ServiceResult<{ reportId: string }>> {
  const tenancy = await assertReportTenancy(
    { user: { id: actorUserId } },
    reportId,
  );
  // Collapse "report does not exist" and "report belongs to another tenant"
  // into the same NOT_FOUND result — no existence leak across tenants.
  if (!tenancy.ok) {
    return { ok: false, code: "NOT_FOUND", message: "Report not found" };
  }
  return { ok: true, data: { reportId: tenancy.data.id } };
}

// ─── Init ─────────────────────────────────────────────────────────────────────

export async function init(
  args: InitArgs,
): Promise<ServiceResult<ClaimProgress>> {
  const existing = await prisma.claimProgress.findUnique({
    where: { reportId: args.reportId },
    select: { id: true },
  });
  if (existing) {
    return {
      ok: false,
      code: "ALREADY_EXISTS",
      message: "ClaimProgress already exists for this report",
    };
  }

  // Verify the report exists and the actor owns it (tenancy gate).
  const access = await assertReportOwnership(
    args.reportId,
    args.actorUserId,
    args.actorRole,
  );
  if (!access.ok) return access;

  // RA-8887: `args.inspectionId` comes from a request body. ClaimProgress is
  // looked up by it with no owner filter (audit lifecycle events, lifecycle
  // mirror), so an inspection the caller cannot reach, or one that belongs to
  // a different report, must never be stored. Refuse before any write, with
  // the same NOT_FOUND an unknown inspection gets (no existence leak).
  let inspectionId: string | null = null;
  if (args.inspectionId) {
    const inspectionAccess = await assertInspectionTenancy(
      { user: { id: args.actorUserId } },
      args.inspectionId,
    );
    const belongsToReport = inspectionAccess.ok
      ? await prisma.inspection.findFirst({
          where: { id: args.inspectionId, reportId: args.reportId },
          select: { id: true },
        })
      : null;
    if (!inspectionAccess.ok || !belongsToReport) {
      return {
        ok: false,
        code: "NOT_FOUND",
        message: "Inspection not found",
      };
    }
    inspectionId = belongsToReport.id;
  }

  try {
    const cp = await prisma.claimProgress.create({
      data: {
        reportId: args.reportId,
        inspectionId,
        currentState: "INTAKE",
        version: 0,
        primaryTechnicianId:
          args.actorRole === "TECHNICIAN" ? args.actorUserId : null,
        primaryManagerId:
          args.actorRole === "MANAGER" ? args.actorUserId : null,
      },
    });
    return { ok: true, data: cp };
  } catch {
    return {
      ok: false,
      code: "INTERNAL",
      message: "Failed to create ClaimProgress",
    };
  }
}

// ─── Transition ───────────────────────────────────────────────────────────────

export async function transition(
  args: TransitionArgs,
): Promise<ServiceResult<ProgressTransition>> {
  // M-17: emit attempt at the very top so every attempt is counted, even
  // ones that fail before reaching the DB.
  void recordTransitionAttempt({
    transitionKey: args.key,
    userId: args.actorUserId,
    payload: { reportId: args.reportId, actorRole: args.actorRole },
  });

  // RA-1828 IDOR fix: bind the caller to THIS report before any read or
  // write. Without this, the role gate below would let any authenticated
  // user transition another tenant's claim by supplying their reportId.
  const access = await assertReportOwnership(
    args.reportId,
    args.actorUserId,
    args.actorRole,
  );
  if (!access.ok) {
    void recordTransitionBlocked({
      transitionKey: args.key,
      userId: args.actorUserId,
      payload: { code: "NOT_FOUND" },
    });
    return access;
  }

  const cp = await prisma.claimProgress.findUnique({
    where: { reportId: args.reportId },
    select: {
      id: true,
      reportId: true,
      inspectionId: true,
      currentState: true,
      version: true,
    },
  });
  if (!cp) {
    void recordTransitionBlocked({
      transitionKey: args.key,
      userId: args.actorUserId,
      payload: { code: "NOT_FOUND" },
    });
    return { ok: false, code: "NOT_FOUND", message: "ClaimProgress not found" };
  }

  // Permission gate
  if (!canPerformTransition(args.actorRole, cp.currentState, args.key)) {
    void recordTransitionBlocked({
      claimProgressId: cp.id,
      transitionKey: args.key,
      userId: args.actorUserId,
      payload: { code: "FORBIDDEN", from: cp.currentState },
    });
    return {
      ok: false,
      code: "FORBIDDEN",
      message: `Role ${args.actorRole} cannot perform ${args.key} from ${cp.currentState}`,
    };
  }

  // Resolve the next state from (from, key). State machine is the source of truth.
  const toState = nextState(cp.currentState, args.key);
  if (!toState) {
    void recordTransitionBlocked({
      claimProgressId: cp.id,
      transitionKey: args.key,
      userId: args.actorUserId,
      payload: { code: "INVALID_TRANSITION", from: cp.currentState },
    });
    return {
      ok: false,
      code: "INVALID_TRANSITION",
      message: `Transition ${args.key} is not legal from ${cp.currentState}`,
    };
  }
  // Sanity check — should never fail, defence-in-depth
  if (!isValidTransition(cp.currentState, args.key, toState)) {
    void recordTransitionBlocked({
      claimProgressId: cp.id,
      transitionKey: args.key,
      userId: args.actorUserId,
      payload: { code: "INVALID_TRANSITION", reason: "sanity_check" },
    });
    return {
      ok: false,
      code: "INVALID_TRANSITION",
      message: "State machine edge rejected at sanity check",
    };
  }

  // Run guard (M-21 v1 ships a minimal guard; M-2 Stage×Evidence contract
  // fleshes this out in a follow-up PR — see .claude/board-2026-04-18/00-board-minutes.md §5.2)
  // An older claim may name only its report. Closing it and clearing a WHS hold
  // read the job's records, so find that job and check this person can open it.
  // Both are also checked again below, with those records locked.
  const readsJob = args.key === "close_claim" || args.key === "whs_cleared";
  let inspectionId = cp.inspectionId;
  if (readsJob) {
    inspectionId ??= (
      await prisma.inspection.findFirst({
        where: { reportId: cp.reportId },
        select: { id: true },
      })
    )?.id ?? null;
    if (inspectionId && !(await assertInspectionTenancy({ user: { id: args.actorUserId } }, inspectionId)).ok) {
      void recordTransitionBlocked({
        claimProgressId: cp.id,
        transitionKey: args.key,
        userId: args.actorUserId,
        payload: { code: "FORBIDDEN", reason: "job_access" },
      });
      return {
        ok: false,
        code: "FORBIDDEN",
        message: "You don't have access to this claim's job. Ask a manager to do this step.",
      };
    }
  }
  const guardContext = {
    claimProgressId: cp.id,
    reportId: cp.reportId,
    inspectionId,
    fromState: cp.currentState,
    toState,
    key: args.key,
  };
  const guardFailure = (guard: GuardResult): ServiceResult<ProgressTransition> => {
    const financial = guard.financial || args.key === "issue_invoice" || args.key === "record_payment";
    void recordTransitionBlocked({
      claimProgressId: cp.id,
      transitionKey: args.key,
      userId: args.actorUserId,
      payload: {
        code: "GUARD_FAILED",
        reason: financial ? null : guard.reason ?? null,
      },
    });
    return {
      ok: false,
      code: "GUARD_FAILED",
      message: guard.reason ?? "Guard function rejected transition",
      ...(financial && { financial: true }),
    };
  };
  let firstCheck: GuardResult;
  try {
    firstCheck = await runGuard(prisma, guardContext);
  } catch (err) {
    // Nothing was written: the step is safe to try again.
    console.error("[progress.transition] guard read failed", err);
    void recordTransitionBlocked({
      claimProgressId: cp.id,
      transitionKey: args.key,
      userId: args.actorUserId,
      payload: { code: "INTERNAL", stage: "guard" },
    });
    return {
      ok: false,
      code: "INTERNAL",
      message: "The checks for this step could not be completed; try again",
    };
  }
  if (!firstCheck.passed) return guardFailure(firstCheck);

  // Optimistic-locked write (CLAUDE.md rule 9 analogue — never read-then-write).
  const expectedVersion = args.expectedVersion ?? cp.version;
  try {
    const result = await prisma.$transaction(async (tx) => {
      let guardSnapshot = firstCheck;
      let linkInspectionId: string | null = null;
      if (readsJob) {
        // Incident writes take this lock before their rows, so it comes first.
        await lockInspectionIncidents(tx, inspectionId);
        const locked = await lockCloseEvidence(tx, guardContext);
        if (!locked) throw new StaleVersionError();
        if (locked.wrongReport) {
          return {
            failed: {
              passed: false,
              reason: "The claim's job is linked to a different report. Check the report link first.",
              snapshot: { gate: "report_link" },
            } satisfies GuardResult,
          };
        }
        guardSnapshot = await runGuard(tx, { ...guardContext, inspectionId: locked.inspectionId });
        if (!guardSnapshot.passed) return { failed: guardSnapshot };
        // The steps after a cleared hold read the claim's own job link, so an
        // older claim that names only its report is linked to its job here.
        if (args.key === "whs_cleared" && !cp.inspectionId && locked.inspectionId) {
          const other = await tx.claimProgress.findFirst({
            where: { inspectionId: locked.inspectionId, id: { not: cp.id } },
            select: { id: true },
          });
          if (other) {
            return {
              failed: {
                passed: false,
                reason: "This job is already linked to a different claim. Check the report link first.",
                snapshot: { gate: "report_link" },
              } satisfies GuardResult,
            };
          }
          linkInspectionId = locked.inspectionId;
        }
      }
      // RA-8808: an incident saved since the first check must still hold the
      // claim, so steps that depend on incidents are checked again here, in
      // the transaction that moves the claim and with incident writes queued.
      if (!readsJob && cp.inspectionId && INCIDENT_CHECKED_STEPS.has(args.key)) {
        await lockInspectionIncidents(tx, cp.inspectionId);
        guardSnapshot = await runGuard(tx, guardContext);
        if (!guardSnapshot.passed) return { failed: guardSnapshot };
      }
      // RA-8804: the same for drying. A wet reading saved since the first
      // check still holds the claim.
      if (cp.inspectionId && DRYING_CHECKED_STEPS.has(args.key)) {
        await holdDryingReadings(tx, cp.inspectionId);
        guardSnapshot = await runGuard(tx, guardContext);
        if (!guardSnapshot.passed) return { failed: guardSnapshot };
      }

      const updated = await tx.claimProgress.updateMany({
        where: {
          id: cp.id, version: expectedVersion,
          ...(readsJob && { inspectionId: cp.inspectionId, reportId: cp.reportId }),
        },
        data: {
          currentState: toState,
          previousState: cp.currentState,
          version: { increment: 1 },
          ...(linkInspectionId && { inspectionId: linkInspectionId }),
          ...(toState === "CLOSED" || toState === "WITHDRAWN"
            ? { closedAt: new Date() }
            : {}),
        },
      });
      if (updated.count === 0) {
        throw new StaleVersionError();
      }

      const integrityHash = computeIntegrityHash({
        claimProgressId: cp.id,
        fromState: cp.currentState,
        toState,
        actorUserId: args.actorUserId,
        // note: transitionedAt is set by DB default; we hash a deterministic
        // placeholder here and the verifier recomputes on read using the
        // committed timestamp. The hash is stored for tamper-detection;
        // precise timestamp-matching happens at verify time.
      });

      // M-14: classify guard's reported gaps. Unknown keys are dropped
      // with a warning — programming-error path, must not block users.
      const reported = [
        ...(guardSnapshot.softGaps ?? []),
        ...(guardSnapshot.auditGaps ?? []),
      ];
      const buckets = classifyGaps(reported);
      if (buckets.unknown.length > 0) {
        console.warn("[progress.transition] guard returned unknown gate keys", {
          transitionKey: args.key,
          unknown: buckets.unknown,
        });
      }

      const trans = await tx.progressTransition.create({
        data: {
          claimProgressId: cp.id,
          transitionKey: args.key,
          fromState: cp.currentState,
          toState,
          actorUserId: args.actorUserId,
          actorRole: args.actorRole,
          actorName: args.actorName,
          actorIp: args.actorIp ?? null,
          guardSnapshot: guardSnapshot.snapshot as Prisma.InputJsonValue,
          integrityHash,
          softGaps:
            buckets.soft.length > 0
              ? (buckets.soft as Prisma.InputJsonValue)
              : Prisma.JsonNull,
          auditGaps:
            buckets.audit.length > 0
              ? (buckets.audit as Prisma.InputJsonValue)
              : Prisma.JsonNull,
        },
      });

      return { trans, buckets };
    });
    if (result.failed) return guardFailure(result.failed);

    // M-17: success event — fire-and-forget, must not block return.
    void recordTransitionSuccess({
      claimProgressId: cp.id,
      transitionId: result.trans.id,
      transitionKey: args.key,
      userId: args.actorUserId,
      payload: { from: cp.currentState, to: toState },
    });

    // M-14: emit one progress.evidence.missing per non-blocking gap so
    // the M-15 governance roll-up has fine-grained input.
    for (const gap of result.buckets.soft) {
      void recordEvidenceMissing({
        claimProgressId: cp.id,
        transitionId: result.trans.id,
        transitionKey: args.key,
        gateKey: gap,
        userId: args.actorUserId,
        payload: { classification: "SOFT" },
      });
    }
    for (const gap of result.buckets.audit) {
      void recordEvidenceMissing({
        claimProgressId: cp.id,
        transitionId: result.trans.id,
        transitionKey: args.key,
        gateKey: gap,
        userId: args.actorUserId,
        payload: { classification: "AUDIT" },
      });
    }

    // Integration fan-out is fire-and-forget — Sprint 2 (M-11, M-18, M-19)
    // wires Xero / DocuSign / Guidewire / Twilio into this hook.
    void dispatchIntegrations(result.trans.id, args.key).catch((err) => {
      console.error("[progress] integration dispatch failed", {
        transitionId: result.trans.id,
        err,
      });
    });

    return { ok: true, data: result.trans };
  } catch (err) {
    if (err instanceof StaleVersionError || (readsJob && isCloseConflict(err))) {
      void recordTransitionBlocked({
        claimProgressId: cp.id,
        transitionKey: args.key,
        userId: args.actorUserId,
        payload: { code: "STALE_VERSION" },
      });
      return {
        ok: false,
        code: "STALE_VERSION",
        message: "Another writer advanced the claim; refresh and retry",
      };
    }
    console.error("[progress.transition] failed", err);
    void recordTransitionBlocked({
      claimProgressId: cp.id,
      transitionKey: args.key,
      userId: args.actorUserId,
      payload: { code: "INTERNAL" },
    });
    return {
      ok: false,
      code: "INTERNAL",
      message: "Transition commit failed",
    };
  }
}

// ─── Reads ────────────────────────────────────────────────────────────────────

export async function getState(
  reportId: string,
  actorUserId: string,
  actorRole: ProgressRole,
): Promise<
  ServiceResult<{
    progress: ClaimProgress;
    recentTransitions: ProgressTransition[];
  }>
> {
  // RA-1828 IDOR fix: caller must own the report before any read.
  const access = await assertReportOwnership(reportId, actorUserId, actorRole);
  if (!access.ok) return access;

  const cp = await prisma.claimProgress.findUnique({
    where: { reportId },
  });
  if (!cp) {
    return { ok: false, code: "NOT_FOUND", message: "ClaimProgress not found" };
  }
  if (!canRead(actorRole, cp.currentState)) {
    return {
      ok: false,
      code: "FORBIDDEN",
      message: `Role ${actorRole} cannot read claim in ${cp.currentState}`,
    };
  }
  const recentTransitions = await prisma.progressTransition.findMany({
    where: { claimProgressId: cp.id },
    orderBy: { transitionedAt: "desc" },
    take: 20,
  });
  return { ok: true, data: { progress: cp, recentTransitions } };
}

export async function getHistory(
  reportId: string,
  actorUserId: string,
  actorRole: ProgressRole,
  take = 250,
): Promise<ServiceResult<ProgressTransition[]>> {
  // RA-1828 IDOR fix: caller must own the report before any read.
  const access = await assertReportOwnership(reportId, actorUserId, actorRole);
  if (!access.ok) return access;

  const cp = await prisma.claimProgress.findUnique({
    where: { reportId },
    select: { id: true, currentState: true },
  });
  if (!cp) {
    return { ok: false, code: "NOT_FOUND", message: "ClaimProgress not found" };
  }
  if (!canRead(actorRole, cp.currentState)) {
    return { ok: false, code: "FORBIDDEN", message: "Not readable" };
  }
  const rows = await prisma.progressTransition.findMany({
    where: { claimProgressId: cp.id },
    orderBy: { transitionedAt: "asc" },
    take: Math.min(take, 500), // hard cap
  });
  return { ok: true, data: rows };
}

// ─── Internal ─────────────────────────────────────────────────────────────────

class StaleVersionError extends Error {}

function computeIntegrityHash(args: {
  claimProgressId: string;
  fromState: ClaimState;
  toState: ClaimState;
  actorUserId: string;
}): string {
  const input = [
    args.claimProgressId,
    args.fromState,
    args.toState,
    args.actorUserId,
  ].join(":");
  return crypto.createHash("sha256").update(input).digest("hex");
}

/**
 * Per-transition guard dispatcher (Board M-2). Looks up the registered
 * guard for the transition key and runs it against the live prisma client.
 * Guards implement the Stage × Required Evidence matrix from Board
 * minutes §5.2 — see lib/progress/guards/ for the 20 per-key handlers.
 */
/** Steps that need drying to be met and signed off on the latest readings. */
const DRYING_CHECKED_STEPS: ReadonlySet<TransitionKey> = new Set<TransitionKey>([
  "certify_drying",
  "initiate_closeout",
]);

/** The steps whose guards read WHS incidents. */
export const INCIDENT_CHECKED_STEPS: ReadonlySet<TransitionKey> = new Set<TransitionKey>([
  "attest_stabilisation",
  "whs_incident_raised",
  "whs_cleared",
  "initiate_closeout",
  "close_claim",
]);

async function runGuard(
  db: typeof prisma | Prisma.TransactionClient,
  ctx: GuardContext,
): Promise<GuardResult> {
  const { guardFor } = await import("./guards");
  const guard = guardFor(ctx.key);
  return guard(db, ctx);
}

async function dispatchIntegrations(transitionId: string, key: TransitionKey) {
  // M-19: attest_stabilisation triggers the carrier packet submission.
  // Env-gated — when GUIDEWIRE_SANDBOX_URL is unset, this is a no-op.
  if (key === "attest_stabilisation") {
    await dispatchStabilisationPacket(transitionId);
  }
  // Sprint-2 (M-11, M-18, M-13) wires Xero / DocuSign / Twilio here.
}

async function dispatchStabilisationPacket(transitionId: string) {
  // Lazy import to keep the cold-path light and avoid pulling integration
  // code into the hot transition path bundle.
  const { buildStabilisationPacket, submitToCarrier } =
    await import("./integrations/stabilisation-packet");

  const built = await buildStabilisationPacket(transitionId, {
    loadTransition: async (id) => {
      const row = await prisma.progressTransition.findUnique({
        where: { id },
        select: {
          id: true,
          claimProgressId: true,
          transitionKey: true,
          transitionedAt: true,
          integrityHash: true,
          guardSnapshot: true,
          actorUserId: true,
          actorRole: true,
          actorName: true,
          attestations: {
            select: {
              id: true,
              attestationType: true,
              attestorEmail: true,
              integrityHash: true,
            },
          },
        },
      });
      if (!row) return null;

      const user = await prisma.user.findUnique({
        where: { id: row.actorUserId },
        select: { email: true },
      });

      return {
        id: row.id,
        claimProgressId: row.claimProgressId,
        transitionKey: row.transitionKey,
        transitionedAt: row.transitionedAt,
        integrityHash: row.integrityHash,
        guardSnapshot:
          row.guardSnapshot &&
          typeof row.guardSnapshot === "object" &&
          !Array.isArray(row.guardSnapshot)
            ? (row.guardSnapshot as Record<string, unknown>)
            : null,
        attestor: {
          userId: row.actorUserId,
          role: row.actorRole,
          name: row.actorName,
          email: user?.email ?? "",
        },
        evidenceManifest: row.attestations.map((a) => ({
          type: a.attestationType,
          id: a.id,
          hash: a.integrityHash,
        })),
        origin: process.env.NEXT_PUBLIC_APP_URL ?? null,
      };
    },
  });

  if (!built.ok) {
    console.warn("[m19] buildStabilisationPacket failed", {
      transitionId,
      error: built.error,
    });
    return;
  }

  // V1: submit to guidewire only when configured. M-18 procurement gates
  // wider rollout; until then the env var stays unset and this is a no-op.
  const r = await submitToCarrier(built.packet, "guidewire");
  if (!r.ok) {
    console.warn("[m19] submitToCarrier(guidewire) failed", {
      transitionId,
      error: r.error,
      status: r.status,
    });
  } else {
    console.info("[m19] submitToCarrier(guidewire) ok", {
      transitionId,
      carrierRef: r.carrierRef,
    });
  }
}

// Re-export for callers
export { TRANSITION_KEYS };
export type { TransitionKey };
