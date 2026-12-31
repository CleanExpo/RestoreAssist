/**
 * V1 Phase 4 (P4-1) — bounded ClaimContext for Margot / field assist.
 */

import type { PrismaClient } from "@prisma/client";
import { latestMonitoringReadingsForDryingGoal } from "@/lib/moisture/latest-monitoring-readings";
import { pickReferenceReadings, readingGoalStatus } from "@/lib/iicrc-dry-standards";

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
  /** RA-9240: readings nobody could judge, so 0 wet is not read as all dry. */
  notAssessedCount: number;
  baselineCaptured: boolean;
  monitoringPointCount: number;
  completenessHint: string | null;
};

/** The readings a claim is judged on: not struck out, and at most 200 a job. */
export const CLAIM_READINGS = {
  where: { invalidatedAt: null },
  take: 200,
} as const;

/**
 * Whether a job has a baseline, and how many monitoring points. The one rule
 * for both: one job read here, or many at once in the completeness inbox.
 */
export function moistureFacts(
  readings: readonly { isBaseline: boolean; isMonitoringPoint: boolean }[],
): Pick<ClaimContext, "baselineCaptured" | "monitoringPointCount"> {
  return {
    baselineCaptured: readings.some((r) => r.isBaseline),
    monitoringPointCount: readings.filter((r) => r.isMonitoringPoint).length,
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
    },
  });
  if (!inspection) return null;

  const readings = await prisma.moistureReading.findMany({
    where: { inspectionId: args.inspectionId, ...CLAIM_READINGS.where },
    select: {
      id: true,
      location: true,
      surfaceType: true,
      moistureLevel: true,
      unit: true,
      isBaseline: true,
      isMonitoringPoint: true,
      invalidatedAt: true,
      recordedAt: true,
      createdAt: true,
    },
    take: CLAIM_READINGS.take,
  });

  const latest = latestMonitoringReadingsForDryingGoal(readings);
  // RA-8517: no fixed number here. The drying goal owner decides, using the
  // job's reference readings first and the guide only without one.
  const references = pickReferenceReadings(readings);
  // RA-9240: a reading that is not moisture is not counted as a wet one.
  const statuses = latest.map((r) => readingGoalStatus(r, references).status);
  const wetReadingCount = statuses.filter((s) => s === "wet" || s === "drying").length;
  const notAssessedCount = statuses.filter((s) => s === "not-assessed").length;
  const { baselineCaptured, monitoringPointCount } = moistureFacts(readings);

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
    notAssessedCount,
    baselineCaptured,
    monitoringPointCount,
    completenessHint:
      missingFields.length === 0
        ? null
        : `Complete: ${missingFields.join(", ")}`,
  };
}
