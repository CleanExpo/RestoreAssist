/**
 * Return-visit round: where the job's drying stands now, for the drying-goal
 * certificate. One function, run once to answer and again under the job lock
 * just before certifying, so what is certified is what is stored.
 *
 *  - Readings on a REMOVED point (material cut out) leave the evaluation;
 *    their history stays.
 *  - Each point's own dry target applies when stricter (withPointTarget).
 *  - Every ACTIVE or STOPPED point needs a valid reading: one unmeasured point, or one
 *    whose readings were all invalidated, keeps the goal open.
 *  - No visit may be open: an open round can still change (a removal undone,
 *    a reading replaced), so a certificate waits until it is submitted.
 */
import type { Prisma } from "@prisma/client";
import { evaluateDryingGoal, pickReferenceReadings } from "@/lib/iicrc-dry-standards";
import { latestMonitoringReadingsForDryingGoal } from "./latest-monitoring-readings";

export const CURRENT_DRYING_READING_SELECT = {
  id: true,
  location: true,
  surfaceType: true,
  moistureLevel: true,
  isBaseline: true,
  isMonitoringPoint: true,
  unit: true,
  invalidatedAt: true,
  recordedAt: true,
  createdAt: true,
  pointId: true,
  point: { select: { status: true, dryTarget: true } },
} as const;

export type CurrentDryingRow = Prisma.MoistureReadingGetPayload<{
  select: typeof CURRENT_DRYING_READING_SELECT;
}>;
export type ActivePoint = { id: string; room: string; position: string | null; material: string };

export function assessCurrentDrying(
  rows: CurrentDryingRow[],
  requiredPoints: ActivePoint[],
  materialTargets: Record<string, number>,
  openVisit: { visitNumber: number } | null = null,
) {
  const readings = latestMonitoringReadingsForDryingGoal(
    rows.filter((r) => r.point?.status !== "REMOVED"),
  ).map((r) => ({ ...r, pointTarget: r.point?.dryTarget ?? null }));
  const read = new Set(readings.map((r) => r.pointId).filter(Boolean));
  const unreadPoints = requiredPoints.filter((p) => !read.has(p.id));
  const evaluation = evaluateDryingGoal(readings, materialTargets, pickReferenceReadings(rows));
  return {
    readings,
    unreadPoints,
    evaluation,
    openVisit,
    met:
      readings.length > 0 &&
      unreadPoints.length === 0 &&
      evaluation.failing.length === 0 &&
      openVisit === null,
  };
}

export type CurrentDrying = ReturnType<typeof assessCurrentDrying>;

export async function loadCurrentDrying(
  db: Pick<Prisma.TransactionClient, "moistureReading" | "moisturePoint" | "siteVisit">,
  inspectionId: string,
  materialTargets: Record<string, number>,
): Promise<CurrentDrying> {
  const [rows, requiredPoints, openVisit] = await Promise.all([
    db.moistureReading.findMany({ where: { inspectionId }, select: CURRENT_DRYING_READING_SELECT }),
    db.moisturePoint.findMany({
      where: { inspectionId, status: { in: ["ACTIVE", "STOPPED"] } },
      select: { id: true, room: true, position: true, material: true },
      orderBy: [{ room: "asc" }, { createdAt: "asc" }],
    }),
    db.siteVisit.findFirst({
      where: { inspectionId, submittedAt: null },
      select: { visitNumber: true },
    }),
  ]);
  return assessCurrentDrying(rows, requiredPoints, materialTargets, openVisit);
}

/** "Hallway (north wall)" — how a technician named the point. */
export function unreadPointNames(points: ActivePoint[]): string {
  return points.map((p) => (p.position ? `${p.room} (${p.position})` : p.room)).join(", ");
}
