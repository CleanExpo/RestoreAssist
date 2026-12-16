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
import { evaluateDryingGoal, materialKey, pickReferenceReadings } from "@/lib/iicrc-dry-standards";
import { latestMonitoringReadingsForDryingGoal, pointKey, type MoistureReadingRow } from "@/lib/moisture/latest-monitoring-readings";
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
      isBaseline: true, isMonitoringPoint: true, invalidatedAt: true,
      recordedAt: true, createdAt: true,
    },
  });
  const baselineCount = readings.filter((r) => r.isBaseline && !r.invalidatedAt).length;
  const monitored = readings.filter((r) => r.isMonitoringPoint && !r.isBaseline);
  const monitoringCount = monitored.filter((r) => !r.invalidatedAt).length;
  const references = pickReferenceReadings(readings);
  const targets: Record<string, number> = {};
  for (const [key, value] of Object.entries(materialTargets ?? {})) {
    if (typeof value === "number" && Number.isFinite(value)) targets[materialKey(key)] = value;
  }

  // Without a stored target or applicable reference, keep the original
  // evidence checks. Do not substitute a default guide value.
  const hasTarget = (r: MoistureReadingRow) => {
    const key = materialKey(r.surfaceType);
    return Number.isFinite(targets[key]) ||
      (isMoistureContentUnit(r.unit) && Number.isFinite(references[key]));
  };
  // As on the drying-goal page, an unflagged reading can supersede a flagged one.
  const latest = latestMonitoringReadingsForDryingGoal(readings);
  // An invalidated point must not disappear behind another point's pass.
  const validPoints = new Set(latest.map(pointKey));
  const missing = monitored.some((r) => hasTarget(r) && !validPoints.has(pointKey(r)));
  const { failing } = evaluateDryingGoal(latest.filter(hasTarget), targets, references);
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
