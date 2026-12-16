/**
 * Close readiness — the inspection-level conditions that must hold before a
 * job or claim is closed, independent of how the invoice is linked.
 *
 * Shared by `closeClaimGuard` (claim Progress transition, report-keyed) and
 * the Close Job route (inspection-keyed), so both enforce the same rules:
 *   - No PENDING ScopeVariation
 *   - No unresolved (not CLOSED) WHSIncident of HIGH/CRITICAL severity
 *   - If a drying goal exists, the latest goal must be met and the job
 *     must have at least one valid baseline reading and at least one
 *     valid monitoring reading.
 *
 * Reasons are plain English for the office: they are shown in the UI.
 */
import type { PrismaClient } from "@prisma/client";
import type { GuardResult } from "./types";

type Db = Pick<PrismaClient, "scopeVariation" | "wHSIncident" | "dryingGoalRecord" | "moistureReading">;

export async function closeReadinessChecks(
  db: unknown,
  inspectionId: string,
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
      select: { id: true, goalAchieved: true },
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

  if (goal) {
    // Sign-off belongs to the DRYING_CERTIFIED transition only.
    if (!goal.goalAchieved) {
      return {
        passed: false,
        reason: "Drying isn't finished: the drying goal hasn't been met. Finish drying on the Drying page before closing the job.",
        snapshot: { goalRecordId: goal.id, goalAchieved: false },
      };
    }
    const [baselineCount, monitoringCount] = await Promise.all([
      prisma.moistureReading.count({
        where: { inspectionId, isBaseline: true, invalidatedAt: null },
      }),
      prisma.moistureReading.count({
        // A baseline is reference only, even if also flagged as monitoring.
        where: { inspectionId, isMonitoringPoint: true, isBaseline: false, invalidatedAt: null },
      }),
    ]);
    const hasBaseline = baselineCount > 0;
    const hasMonitoring = monitoringCount > 0;
    if (!hasBaseline || !hasMonitoring) {
      const missing = !hasBaseline ? "baseline" : "monitoring";
      return {
        passed: false,
        reason: `Drying isn't finished: there is no valid ${missing} reading. Record one on the Drying page before closing the job.`,
        snapshot: { goalRecordId: goal.id, hasBaseline, hasMonitoring },
      };
    }
  }

  return {
    passed: true,
    snapshot: { pendingVariations: 0, openWhs: 0, dryingStarted: !!goal },
  };
}
