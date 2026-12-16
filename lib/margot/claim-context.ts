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
  // Return-visit round: points are counted from the points themselves, and
  // each point contributes exactly its newest reading (newest first, id as the
  // tie-break), however many visits it has been read on. A point whose
  // material was cut out (REMOVED) is history, not a current point.
  const [pointRows, legacyRows, pointCount] = await Promise.all([
    prisma.moistureReading.findMany({
      where: {
        inspectionId: args.inspectionId,
        invalidatedAt: null,
        pointId: { not: null },
        point: { status: { not: "REMOVED" } },
      },
      select,
      distinct: ["pointId"],
      orderBy: [{ pointId: "asc" }, { recordedAt: "desc" }, { id: "desc" }],
    }),
    // Older readings without a point: the newest 200, in a fixed order.
    prisma.moistureReading.findMany({
      where: { inspectionId: args.inspectionId, invalidatedAt: null, pointId: null },
      select,
      orderBy: [{ recordedAt: "desc" }, { id: "desc" }],
      take: 200,
    }),
    prisma.moisturePoint.count({
      where: { inspectionId: args.inspectionId, status: { not: "REMOVED" } },
    }),
  ]);
  const readings = [
    ...pointRows.filter((r) => r.pointId),
    ...legacyRows.filter((r) => !r.pointId),
  ];

  const latest = latestMonitoringReadingsForDryingGoal(readings);
  // RA-8517: no fixed number here. The drying goal owner decides, using the
  // job's reference readings first and the guide only without one.
  const references = pickReferenceReadings(readings);
  const wetReadingCount = latest.filter(
    (r) =>
      readingGoalStatus(
        { surfaceType: r.surfaceType, moistureLevel: r.moistureLevel, unit: r.unit },
        references,
      ).status !== "dry",
  ).length;
  const baselineCaptured = readings.some((r) => r.isBaseline);
  // Permanent points from the point table, plus older point-less monitoring
  // spots grouped by location and material as before.
  const monitoringPointCount =
    pointCount +
    new Set(
      legacyRows
        .filter((r) => !r.pointId && r.isMonitoringPoint)
        .map((r) => `${r.location.trim().toLowerCase()}|${r.surfaceType.trim().toLowerCase()}`),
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
