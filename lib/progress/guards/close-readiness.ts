/**
 * Close readiness — the inspection-level conditions that must hold before a
 * job or claim is closed, independent of how the invoice is linked.
 *
 * Shared by `closeClaimGuard` (claim Progress transition, report-keyed) and
 * the Close Job route (inspection-keyed), so both enforce the same rules:
 *   - No PENDING ScopeVariation
 *   - No unresolved (not CLOSED) WHSIncident of HIGH/CRITICAL severity
 *
 * Drying never blocks a close. No office screen can set a drying goal, mark it
 * met or sign it off, so a blocked job could never be closed. The snapshot
 * records where the goal stood.
 *
 * Reasons are plain English for the office: they are shown in the UI.
 */
import type { PrismaClient } from "@prisma/client";
import type { GuardResult } from "./types";

type Db = Pick<PrismaClient, "scopeVariation" | "wHSIncident" | "dryingGoalRecord">;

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

  return {
    passed: true,
    snapshot: {
      pendingVariations: 0,
      openWhs: 0,
      dryingGoal: goal && { id: goal.id, achieved: goal.goalAchieved },
    },
  };
}
