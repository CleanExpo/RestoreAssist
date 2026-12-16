/**
 * Close readiness — the inspection-level conditions that must hold before a
 * job or claim is closed, independent of how the invoice is linked.
 *
 * Shared by `closeClaimGuard` (claim Progress transition, report-keyed) and
 * the Close Job route (inspection-keyed), so both enforce the same rules:
 *   - No PENDING ScopeVariation
 *   - No unresolved (not CLOSED) WHSIncident of HIGH/CRITICAL severity
 *   - When drying was formally started (a DryingGoalRecord exists), drying is
 *     certified: achieved, signed off, baseline and monitoring readings that
 *     have not been invalidated (see certifyDryingGuard), AND the current
 *     readings still meet the goal: newer wet readings after certification
 *     block closing until the job is dry again
 *
 * Reasons are plain English for the office: they are shown in the UI.
 */
import { ClaimState, type PrismaClient } from "@prisma/client";
import type { GuardResult } from "./types";
import { certifyDryingGuard } from "./drying";
import { currentDryness, DRYNESS_READING_SELECT } from "@/lib/drying/current-dryness";

type Db = Pick<PrismaClient, "scopeVariation" | "wHSIncident" | "dryingGoalRecord" | "moistureReading">;

/** Map certifyDryingGuard's internal reasons to wording the office can act on. */
export function plainDryingReason(reason: string | undefined): string {
  const r = reason ?? "";
  if (/No DryingGoalRecord/i.test(r)) return "there is no drying goal record";
  if (/goalAchieved=false/i.test(r)) return "the drying goal hasn't been met";
  if (/signed off/i.test(r)) return "the drying goal hasn't been signed off";
  if (/baseline/i.test(r)) return "there is no valid baseline reading";
  if (/monitoring/i.test(r)) return "there is no valid monitoring reading";
  return "check the drying record";
}

export async function closeReadinessChecks(
  db: unknown,
  inspectionId: string,
): Promise<GuardResult> {
  const prisma = db as Db;

  const [pendingVariations, openWhs, goalRecords] = await Promise.all([
    prisma.scopeVariation.count({
      where: { inspectionId, status: "PENDING" },
    }),
    prisma.wHSIncident.count({
      where: {
        inspectionId,
        severity: { in: ["HIGH", "CRITICAL"] },
        // OPEN, UNDER_REVIEW and REQUIRES_ESCALATION are all unresolved.
        status: { not: "CLOSED" },
      },
    }),
    prisma.dryingGoalRecord.count({ where: { inspectionId } }),
  ]);

  if (pendingVariations > 0) {
    const one = pendingVariations === 1;
    return {
      passed: false,
      reason: `${pendingVariations} scope variation${one ? " is" : "s are"} still awaiting approval. Approve or reject ${one ? "it" : "them"} before closing the job.`,
      snapshot: { pendingVariations },
    };
  }
  if (openWhs > 0) {
    const one = openWhs === 1;
    return {
      passed: false,
      reason: `${openWhs} high or critical WHS incident${one ? " is" : "s are"} still unresolved. Close ${one ? "it" : "them"} before closing the job.`,
      snapshot: { openWhs },
    };
  }

  const dryingStarted = goalRecords > 0;
  if (dryingStarted) {
    const drying = await certifyDryingGuard(db, {
      claimProgressId: "",
      reportId: "",
      inspectionId,
      fromState: ClaimState.DRYING_ACTIVE,
      toState: ClaimState.DRYING_CERTIFIED,
      key: "certify_drying",
    });
    if (!drying.passed) {
      return {
        passed: false,
        reason: `Drying isn't certified: ${plainDryingReason(drying.reason)}. Complete and sign off drying before closing the job.`,
        snapshot: { drying: drying.snapshot },
      };
    }
    // Certified once is not enough: the readings as they are now must still
    // meet the goal the certificate states.
    const [goal, readings] = await Promise.all([
      prisma.dryingGoalRecord.findFirst({
        where: { inspectionId },
        orderBy: { createdAt: "desc" },
        select: { materialTargets: true },
      }),
      prisma.moistureReading.findMany({
        where: { inspectionId, invalidatedAt: null },
        select: DRYNESS_READING_SELECT,
      }),
    ]);
    const now = currentDryness(readings, goal?.materialTargets);
    if (!now.dry) {
      return {
        passed: false,
        reason:
          now.readingsChecked === 0
            ? "Drying isn't certified: there are no current moisture readings. Record a reading before closing the job."
            : `Drying isn't certified: ${now.failing.length} current reading${now.failing.length === 1 ? " is" : "s are"} above the drying goal. Take new readings once it's dry before closing the job.`,
        snapshot: { failing: now.failing.length, readingsChecked: now.readingsChecked },
      };
    }
  }

  return {
    passed: true,
    snapshot: { pendingVariations: 0, openWhs: 0, dryingStarted },
  };
}
