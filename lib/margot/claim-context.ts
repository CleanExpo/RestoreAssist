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
    "inspection" | "moistureReading" | "moisturePoint" | "waterDamageClassification" | "report"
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

  const select = {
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
    pointId: true,
  } as const;
  const job = { inspectionId: args.inspectionId, invalidatedAt: null };
  // No sampling anywhere: each query returns exactly the rows it needs, in a
  // fixed order (newest first, id as the tie-break), however long the job.
  const [pointRows, legacyRows, baselines, legacySpots, pointCount] = await Promise.all([
    // Each permanent point's newest reading. A point whose material was cut
    // out (REMOVED) is history, not a current point.
    prisma.moistureReading.findMany({
      where: { ...job, isBaseline: false, pointId: { not: null }, point: { status: { not: "REMOVED" } } },
      select,
      distinct: ["pointId"],
      orderBy: [{ pointId: "asc" }, { recordedAt: "desc" }, { id: "desc" }],
    }),
    // Older readings without a point: the newest per location and material.
    prisma.moistureReading.findMany({
      where: { ...job, isBaseline: false, pointId: null },
      select,
      distinct: ["location", "surfaceType"],
      orderBy: [{ location: "asc" }, { surfaceType: "asc" }, { recordedAt: "desc" }, { id: "desc" }],
    }),
    // Every reference (baseline) reading, however old.
    prisma.moistureReading.findMany({
      where: { ...job, isBaseline: true },
      select,
      orderBy: [{ recordedAt: "desc" }, { id: "desc" }],
    }),
    // Older point-less monitoring spots, for the point count.
    prisma.moistureReading.findMany({
      where: { ...job, isMonitoringPoint: true, pointId: null },
      select: { location: true, surfaceType: true },
      distinct: ["location", "surfaceType"],
    }),
    prisma.moisturePoint.count({
      where: { inspectionId: args.inspectionId, status: { not: "REMOVED" } },
    }),
  ]);

  const latest = latestMonitoringReadingsForDryingGoal([...pointRows, ...legacyRows]);
  // RA-8517: no fixed number here. The drying goal owner decides, using the
  // job's reference readings first and the guide only without one.
  const references = pickReferenceReadings(baselines);
  const wetReadingCount = latest.filter(
    (r) =>
      readingGoalStatus(
        { surfaceType: r.surfaceType, moistureLevel: r.moistureLevel, unit: r.unit },
        references,
      ).status !== "dry",
  ).length;
  const baselineCaptured = baselines.length > 0;
  // Permanent points from the point table, plus older point-less monitoring
  // spots grouped by location and material as before.
  const monitoringPointCount =
    pointCount +
    new Set(
      legacySpots.map((r) => `${r.location.trim().toLowerCase()}|${r.surfaceType.trim().toLowerCase()}`),
    ).size;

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
