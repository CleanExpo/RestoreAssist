/**
 * RA-8804: what a drying sign-off needs, and which readings it covers.
 *
 * The sign-off and the claim's "Certify drying" step both judge the readings
 * here, so the screen can never record a sign-off the claim would refuse.
 */
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import {
  dryingGoalProgressMessage,
  evaluateDryingGoal,
  materialKey,
  newestReferences,
} from "@/lib/iicrc-dry-standards";
import {
  countMonitoringPoints,
  latestMonitoringReadingsForDryingGoal,
} from "@/lib/moisture/latest-monitoring-readings";
import { isMoistureContentUnit } from "@/lib/moisture/units";

export const DRYING_READING_SELECT = {
  id: true,
  location: true,
  surfaceType: true,
  depth: true,
  sketchRoomId: true,
  sketchRoom: { select: { floorNumber: true } },
  mapX: true,
  mapY: true,
  moistureLevel: true,
  isBaseline: true,
  isMonitoringPoint: true,
  unit: true,
  invalidatedAt: true,
  recordedAt: true,
  createdAt: true,
} satisfies Prisma.MoistureReadingSelect;

/** Oldest first, so two readings with the same time are always judged alike. */
export const DRYING_READING_ORDER = [
  { createdAt: "asc" },
  { id: "asc" },
] satisfies Prisma.MoistureReadingOrderByWithRelationInput[];

export type DryingReading = Prisma.MoistureReadingGetPayload<{
  select: typeof DRYING_READING_SELECT;
}>;

export const REFERENCE_MISSING =
  "Add a moisture reference reading from an unaffected area.";
export const MONITORING_POINT_MISSING =
  "Mark at least one moisture reading as a monitoring point.";
export const SIGN_OFF_OUT_OF_DATE =
  "The readings have changed since drying was signed off. Sign off again.";
export const READINGS_CHANGED_WHILE_SIGNING =
  "The readings changed while you were signing, so nothing was recorded. Check the latest readings, then sign off again.";

/**
 * Reference reading (unaffected like material, same building) first; the
 * stored guide snapshot only where no reference exists.
 *
 * Only moisture readings are judged. A humidity or temperature reading says
 * nothing about how wet the material is, so it can't stand in for a reference
 * or a monitoring point, or replace a wet reading taken at the same spot.
 */
export function judgeDrying(allRows: DryingReading[], materialTargets: unknown) {
  const rows = allRows.filter((row) => isMoistureContentUnit(row.unit));
  const references = newestReferences(rows);
  const readings = latestMonitoringReadingsForDryingGoal(rows);
  const evaluated = evaluateDryingGoal(
    readings,
    (materialTargets ?? {}) as Record<string, number>,
    Object.fromEntries([...references].map(([material, { mc }]) => [material, mc])),
  );
  // The goal is only as good as the reading behind it, so the record names it.
  const evaluation = {
    ...evaluated,
    snapshot: evaluated.snapshot.map((row) => {
      const source =
        row.targetBasis === "reference"
          ? references.get(materialKey(row.surfaceType as string))?.reading
          : undefined;
      return {
        ...row,
        referenceId: source?.id ?? null,
        referenceLocation: source?.location ?? null,
        referenceRoomId: source?.sketchRoomId ?? null,
      };
    }),
  };
  const referenceCount = references.size;
  const monitoringPointCount = countMonitoringPoints(rows);

  const outstanding: string[] = [];
  if (readings.length === 0) outstanding.push("No moisture readings recorded yet.");
  if (evaluation.failing.length > 0) {
    outstanding.push(dryingGoalProgressMessage(evaluation.failing.length));
  }
  if (referenceCount === 0) outstanding.push(REFERENCE_MISSING);
  if (monitoringPointCount === 0) outstanding.push(MONITORING_POINT_MISSING);

  // The floor tells two rooms of the same name apart.
  const floors = new Map(rows.map((row) => [row.id, row.sketchRoom?.floorNumber]));

  return {
    readings,
    evaluation,
    failing: evaluation.failing.map((gap) => ({ ...gap, floor: floors.get(gap.id ?? "") ?? null })),
    referenceCount,
    monitoringPointCount,
    /** Everything still to do, in plain words. Empty when the goal is met. */
    outstanding,
    met: outstanding.length === 0,
  };
}

export type DryingJudgement = ReturnType<typeof judgeDrying>;

// Everything that decides whether a sign-off still holds: which reading, the
// point it was taken at, its value, the goal it was judged against and the
// reference reading that set the goal.
const COVERED_FIELDS = [
  "id",
  "location",
  "surfaceType",
  "depth",
  "sketchRoomId",
  "mapX",
  "mapY",
  "unit",
  "moistureLevel",
  "target",
  "targetBasis",
  "referenceId",
  "referenceLocation",
  "referenceRoomId",
] as const;

/** Null when the snapshot is missing or too old to say what it covered. */
function covered(snapshot: unknown): string | null {
  if (!Array.isArray(snapshot)) return null;
  const rows = snapshot as Array<Record<string, unknown> | null>;
  if (!rows.every((row) => row && COVERED_FIELDS.every((field) => row[field] !== undefined))) {
    return null;
  }
  return rows
    .map((row) => JSON.stringify(COVERED_FIELDS.map((field) => row![field])))
    .sort()
    .join("\n");
}

/**
 * Names the exact readings and goals being judged. The screen sends it back
 * with the sign-off, so nobody signs for a reading they haven't been shown.
 */
export function evidenceVersion(now: DryingJudgement): string {
  return createHash("sha256").update(covered(now.evaluation.snapshot) ?? "").digest("hex");
}

/**
 * True when the goal is still met, on the readings and goals the sign-off was
 * made on. An added, corrected or withdrawn reading makes it false, and so does
 * a reference that is withdrawn or replaced, or a pin that is moved.
 */
export function signOffCovers(finalReadingsSnapshot: unknown, now: DryingJudgement): boolean {
  const then = covered(finalReadingsSnapshot);
  return now.met && then !== null && then === covered(now.evaluation.snapshot);
}

/**
 * Holds the job's readings still until the transaction ends. Every new reading
 * points at its Inspection row, and Postgres makes that insert wait for this
 * lock, whichever screen or tool saves it. Locking the existing readings does
 * the same for a correction.
 */
export async function holdDryingReadings(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  inspectionId: string,
): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "Inspection" WHERE "id" = ${inspectionId} FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "MoistureReading" WHERE "inspectionId" = ${inspectionId} ORDER BY "id" FOR UPDATE`;
}
