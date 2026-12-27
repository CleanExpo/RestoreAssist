/**
 * V1 Phase 4 (P4-1) — bounded ClaimContext for Margot / field assist.
 */

import type { PrismaClient } from "@prisma/client";
import {
  countMonitoringPoints,
  latestMonitoringReadingsForDryingGoal,
} from "@/lib/moisture/latest-monitoring-readings";
import { isMoistureContentUnit } from "@/lib/moisture/units";
import {
  pickReferenceReadings,
  readingGoalStatus,
  storedTargetFor,
  storedTargetsByMaterial,
} from "@/lib/iicrc-dry-standards";

export type ClaimContext = {
  inspectionId: string;
  stage: string;
  claimType: string | null;
  missingFields: string[];
  /**
   * Latest monitoring readings still above their drying goal (the job's
   * reference reading, else the guide value), judged by readingGoalStatus.
   */
  wetReadingCount: number;
  baselineCaptured: boolean;
  monitoringPointCount: number;
  completenessHint: string | null;
};

/**
 * The readings a claim is judged on: every one not struck out. A limit here
 * could hide the only wet point or the only reference behind newer readings.
 */
export const CLAIM_READINGS = {
  where: { invalidatedAt: null },
} as const;

/**
 * Whether a job has a baseline, and how many readings are monitoring points. The one rule
 * for both: one job read here, or many at once in the completeness inbox.
 * Humidity and temperature readings are neither: they don't measure the material.
 */
export function moistureFacts(
  readings: readonly {
    isBaseline: boolean;
    isMonitoringPoint: boolean;
    unit: string | null;
  }[],
): Pick<ClaimContext, "baselineCaptured" | "monitoringPointCount"> {
  const moisture = readings.filter((r) => isMoistureContentUnit(r.unit));
  return {
    baselineCaptured: moisture.some((r) => r.isBaseline),
    monitoringPointCount: moisture.filter((r) => r.isMonitoringPoint && !r.isBaseline).length,
  };
}

export async function loadClaimContext(
  prisma: Pick<
    PrismaClient,
    "inspection" | "moistureReading" | "waterDamageClassification" | "report"
  >,
  args: { inspectionId: string },
): Promise<ClaimContext | null> {
  const inspection = await prisma.inspection.findFirst({
    where: { id: args.inspectionId },
    select: {
      id: true,
      status: true,
      claimType: true,
      claimNumber: true,
      clientId: true,
      report: { select: { incidentDate: true, waterCategory: true } },
      dryingGoalRecord: { select: { materialTargets: true } },
    },
  });
  if (!inspection) return null;

  const recorded = await prisma.moistureReading.findMany({
    where: { inspectionId: args.inspectionId, ...CLAIM_READINGS.where },
    select: {
      id: true,
      location: true,
      surfaceType: true,
      depth: true,
      sketchRoomId: true,
      mapX: true,
      mapY: true,
      moistureLevel: true,
      unit: true,
      isBaseline: true,
      isMonitoringPoint: true,
      invalidatedAt: true,
      recordedAt: true,
      createdAt: true,
    },
  });
  // Filtered before the latest per point is picked, so a temperature reading
  // can't replace a wet one taken at the same spot (RA-8804).
  const readings = recorded.filter((r) => isMoistureContentUnit(r.unit));

  const latest = latestMonitoringReadingsForDryingGoal(readings);
  // RA-8517: no fixed number here. The drying goal owner decides, using the
  // job's reference readings first, then the goals set for it, then the guide.
  const references = pickReferenceReadings(readings);
  const stored = storedTargetsByMaterial(inspection.dryingGoalRecord?.materialTargets);
  const wetReadingCount = latest.filter(
    (r) =>
      readingGoalStatus(
        { surfaceType: r.surfaceType, moistureLevel: r.moistureLevel, unit: r.unit },
        references,
        storedTargetFor(stored, r.surfaceType),
      ).status !== "dry",
  ).length;
  const { baselineCaptured } = moistureFacts(readings);
  const monitoringPointCount = countMonitoringPoints(readings);

  const wdc = await prisma.waterDamageClassification.findUnique({
    where: { inspectionId: args.inspectionId },
    select: { waterCategory: true, damageClass: true },
  });

  const missingFields: string[] = [];
  if (!inspection.clientId) missingFields.push("clientId");
  if (!inspection.claimNumber) missingFields.push("claimNumber");
  if (!wdc?.waterCategory || !wdc?.damageClass) {
    missingFields.push("waterCategoryClass");
  }
  if (!inspection.report?.incidentDate) missingFields.push("incidentDate");
  if (!baselineCaptured) missingFields.push("baselineReading");

  return {
    inspectionId: inspection.id,
    stage: inspection.status,
    claimType: inspection.claimType,
    missingFields,
    wetReadingCount,
    baselineCaptured,
    monitoringPointCount,
    completenessHint:
      missingFields.length === 0
        ? null
        : `Complete: ${missingFields.join(", ")}`,
  };
}
