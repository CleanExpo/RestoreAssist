/**
 * Close readiness — the inspection-level conditions that must hold before a
 * job or claim is closed, independent of how the invoice is linked.
 *
 * Shared by `closeClaimGuard` (claim Progress transition, report-keyed) and
 * the Close Job route (inspection-keyed), so both enforce the same rules:
 *   - No PENDING ScopeVariation
 *   - No unresolved (not CLOSED) WHSIncident of HIGH/CRITICAL severity
 *   - An active drying claim needs a goal. Where a goal exists, the latest
 *     goal must be met and supported by valid baseline and monitoring
 *     readings that still show the job is dry.
 *
 * Reasons are plain English for the office: they are shown in the UI.
 */
import { ClaimState, type PrismaClient } from "@prisma/client";
import type { GuardResult } from "./types";
import { currentDryness, DRYNESS_READING_SELECT } from "@/lib/drying/current-dryness";

type Db = Pick<PrismaClient, "scopeVariation" | "wHSIncident" | "dryingGoalRecord" | "moistureReading">;

export async function closeReadinessChecks(
  db: unknown,
  inspectionId: string,
  { claimState }: { claimState?: ClaimState | null } = {},
): Promise<GuardResult> {
  const prisma = db as Db;

  const [pendingVariations, openWhs, goal] = await Promise.all([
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
    prisma.dryingGoalRecord.findFirst({
      where: { inspectionId },
      orderBy: { createdAt: "desc" },
      select: { id: true, goalAchieved: true, materialTargets: true },
    }),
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

  if (!goal && claimState === ClaimState.DRYING_ACTIVE) {
    return {
      passed: false,
      reason: "Drying was started on this claim but there's no drying goal. Set up and finish drying on the Drying page before closing the job.",
      snapshot: { claimState, dryingStarted: true },
    };
  }

  if (goal) {
    // Sign-off belongs to the DRYING_CERTIFIED transition only.
    if (!goal.goalAchieved) {
      return {
        passed: false,
        reason: "Drying isn't finished: the drying goal hasn't been met. Finish drying on the Drying page before closing the job.",
        snapshot: { goalRecordId: goal.id, goalAchieved: false },
      };
    }
    const readings = await prisma.moistureReading.findMany({
      where: { inspectionId, invalidatedAt: null },
      select: DRYNESS_READING_SELECT,
    });
    const hasBaseline = readings.some((r) => r.isBaseline);
    const hasMonitoring = readings.some((r) => r.isMonitoringPoint);
    if (!hasBaseline || !hasMonitoring) {
      const missing = !hasBaseline ? "baseline" : "monitoring";
      return {
        passed: false,
        reason: `Drying isn't finished: there is no valid ${missing} reading. Record one on the Drying page before closing the job.`,
        snapshot: { goalRecordId: goal.id, hasBaseline, hasMonitoring },
      };
    }
    const now = currentDryness(readings, goal.materialTargets);
    if (!now.dry) {
      return {
        passed: false,
        reason:
          now.readingsChecked === 0
            ? "Drying isn't finished: there are no current moisture readings. Record a reading before closing the job."
            : `Drying isn't finished: ${now.failing.length} current reading${now.failing.length === 1 ? " is" : "s are"} above the drying goal. Take new readings once it's dry before closing the job.`,
        snapshot: { failing: now.failing.length, readingsChecked: now.readingsChecked },
      };
    }
  }

  return {
    passed: true,
    snapshot: { pendingVariations: 0, openWhs: 0, dryingStarted: !!goal },
  };
}
