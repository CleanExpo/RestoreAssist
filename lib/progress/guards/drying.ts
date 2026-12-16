/**
 * Drying-stage guards.
 *
 * Board evidence contract (00-board-minutes.md §5.2):
 *
 *  DRYING_ACTIVE → DRYING_CERTIFIED (certify_drying)
 *    - DryingGoalRecord.goalAchieved = true AND signedOffBy set
 *    - At least one MoistureReading with isBaseline = true (unaffected baseline)
 *    - At least one MoistureReading with isMonitoringPoint = true
 *    - Invalidated readings (invalidatedAt set) never count
 *
 *  SCOPE_APPROVED → DRYING_ACTIVE (commence_drying)
 *    - Minimal guard; drying start doesn't need heavy evidence
 */

import type { PrismaClient } from "@prisma/client";
import { evaluateDryingGoal, pickReferenceReadings } from "@/lib/iicrc-dry-standards";
import { latestMonitoringReadingsForDryingGoal, pointKey } from "@/lib/moisture/latest-monitoring-readings";
import { isMoistureContentUnit } from "@/lib/moisture/units";
import type { GuardFn } from "./types";

type Db = Pick<PrismaClient, "dryingGoalRecord" | "moistureReading">;

/** Read counts and targets from the same evidence for certification and close. */
export async function dryingEvidence(
  db: Db,
  inspectionId: string,
  materialTargets: unknown,
) {
  const readings = await db.moistureReading.findMany({
    where: { inspectionId },
    select: {
      id: true, location: true, surfaceType: true, moistureLevel: true, unit: true,
      isBaseline: true, isMonitoringPoint: true, invalidatedAt: true, replacementReadingId: true,
      recordedAt: true, createdAt: true,
    },
  });
  const moisture = readings.filter((r) => isMoistureContentUnit(r.unit));
  const baselineCount = moisture.filter((r) => r.isBaseline && !r.invalidatedAt).length;
  const monitored = moisture.filter((r) => r.isMonitoringPoint && !r.isBaseline);
  const monitoringCount = monitored.filter((r) => !r.invalidatedAt).length;
  const latest = latestMonitoringReadingsForDryingGoal(moisture);
  const validPoints = new Set(latest.map(pointKey));
  // A correction can move the point. Only accept live material readings on this job.
  const byId = new Map(moisture.map((r) => [r.id, r]));
  function hasLiveReplacement(id: string | null): boolean {
    const seen = new Set<string>();
    while (id && !seen.has(id)) {
      seen.add(id);
      const reading = byId.get(id);
      if (!reading) return false;
      if (!reading.invalidatedAt) return !reading.isBaseline;
      id = reading.replacementReadingId;
    }
    return false;
  }
  const missing = monitored.some((r) =>
    !validPoints.has(pointKey(r)) && !hasLiveReplacement(r.replacementReadingId),
  );
  const { failing } = evaluateDryingGoal(
    latest, (materialTargets ?? {}) as Record<string, number>, pickReferenceReadings(moisture),
  );
  const reason = missing
    ? "A monitoring point has no valid reading. Record a new reading on the Drying page."
    : failing.length
      ? "A monitoring point is above its drying target. Check the latest readings on the Drying page."
      : undefined;
  return { baselineCount, monitoringCount, reason };
}

export const commenceDryingGuard: GuardFn = async (_db, _ctx) => {
  // No DB evidence requirement. The state-machine edge from SCOPE_APPROVED
  // is the gate; carrier authority + scope approval have already been
  // verified upstream in approve_scope.
  return {
    passed: true,
    snapshot: { commencedAt: new Date().toISOString() },
  };
};

export const certifyDryingGuard: GuardFn = async (db, ctx) => {
  if (!ctx.inspectionId) {
    return {
      passed: false,
      reason: "certify_drying requires a linked Inspection",
      snapshot: {},
    };
  }
  const prisma = db as Db;

  const goalRecord = await prisma.dryingGoalRecord.findFirst({
    where: { inspectionId: ctx.inspectionId },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      goalAchieved: true,
      materialTargets: true,
      signedOffBy: true,
      signedOffAt: true,
    },
  });

  if (!goalRecord) {
    return {
      passed: false,
      reason: "No DryingGoalRecord for this inspection — cannot certify",
      snapshot: {},
    };
  }
  if (!goalRecord.goalAchieved) {
    return {
      passed: false,
      reason: "DryingGoalRecord.goalAchieved=false — drying standard not met",
      snapshot: { goalRecordId: goalRecord.id },
    };
  }
  if (!goalRecord.signedOffBy) {
    return {
      passed: false,
      reason: "DryingGoalRecord must be signed off by a senior technician",
      snapshot: { goalRecordId: goalRecord.id },
    };
  }
  const { baselineCount, monitoringCount, reason } = await dryingEvidence(
    prisma, ctx.inspectionId, goalRecord.materialTargets,
  );
  if (baselineCount === 0) {
    return {
      passed: false,
      reason:
        "At least one baseline (unaffected-area) MoistureReading required — Ops Director §3",
      snapshot: { goalRecordId: goalRecord.id, baselineCount: 0 },
    };
  }
  if (monitoringCount === 0) {
    return {
      passed: false,
      reason:
        "At least one monitoring-point MoistureReading required — Ops Director §3",
      snapshot: {
        goalRecordId: goalRecord.id,
        baselineCount,
        monitoringCount: 0,
      },
    };
  }

  if (reason) {
    return { passed: false, reason, snapshot: { goalRecordId: goalRecord.id } };
  }
  return {
    passed: true,
    snapshot: {
      goalRecordId: goalRecord.id,
      signedOffBy: goalRecord.signedOffBy,
      signedOffAt: goalRecord.signedOffAt,
      baselineCount,
      monitoringCount,
    },
  };
};
