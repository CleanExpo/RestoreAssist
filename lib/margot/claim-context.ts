/**
 * V1 Phase 4 (P4-1) — bounded ClaimContext for Margot / field assist.
 */

import type { PrismaClient } from "@prisma/client";
import { currentReadings, judgeReadings } from "@/lib/moisture/judged-readings";
import { countMonitoringPoints } from "@/lib/moisture/latest-monitoring-readings";
import { isMoistureContentUnit } from "@/lib/moisture/units";

export type ClaimContext = {
  inspectionId: string;
  stage: string;
  claimType: string | null;
  missingFields: string[];
  /**
   * Points whose latest reading is still above its drying goal (the job's
   * reference reading, else the goal set for the job, else the guide value).
   */
  wetReadingCount: number;
  /** Points that can't be compared yet: the only reference is on another scale. */
  unresolvedReadingCount: number;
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
  // The sign-off's own judge, so this never calls a point dry that would hold the sign-off.
  const current = currentReadings(
    judgeReadings(recorded, inspection.dryingGoalRecord?.materialTargets),
  );
  const wetReadingCount = current.filter((r) => r.status === "wet" || r.status === "drying").length;
  const unresolvedReadingCount = current.filter((r) => r.status === "unresolved").length;
  const { baselineCaptured } = moistureFacts(recorded);
  const monitoringPointCount = countMonitoringPoints(
    recorded.filter((r) => isMoistureContentUnit(r.unit)),
  );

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
    unresolvedReadingCount,
    baselineCaptured,
    monitoringPointCount,
    completenessHint:
      missingFields.length === 0
        ? null
        : `Complete: ${missingFields.join(", ")}`,
  };
}
