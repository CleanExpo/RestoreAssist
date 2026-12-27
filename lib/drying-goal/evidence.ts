/**
 * RA-8804: what a drying sign-off needs, and which readings it covers.
 *
 * The sign-off and the claim's "Certify drying" step both judge the readings
 * here, so the screen can never record a sign-off the claim would refuse.
 */
import type { Prisma } from "@prisma/client";
import {
  dryingGoalProgressMessage,
  evaluateDryingGoal,
  pickReferenceReadings,
} from "@/lib/iicrc-dry-standards";
import { latestMonitoringReadingsForDryingGoal } from "@/lib/moisture/latest-monitoring-readings";

export const DRYING_READING_SELECT = {
  id: true,
  location: true,
  surfaceType: true,
  depth: true,
  moistureLevel: true,
  isBaseline: true,
  isMonitoringPoint: true,
  unit: true,
  invalidatedAt: true,
  recordedAt: true,
  createdAt: true,
} satisfies Prisma.MoistureReadingSelect;

export type DryingReading = Prisma.MoistureReadingGetPayload<{
  select: typeof DRYING_READING_SELECT;
}>;

export const REFERENCE_MISSING =
  "Add a reference reading from an unaffected area.";
export const MONITORING_POINT_MISSING =
  "Mark at least one reading as a monitoring point.";
export const SIGN_OFF_OUT_OF_DATE =
  "The readings have changed since drying was signed off. Sign off again.";

/** Reference reading (unaffected like material, same building) first; the
 * stored guide snapshot only where no reference exists. */
export function judgeDrying(rows: DryingReading[], materialTargets: unknown) {
  const readings = latestMonitoringReadingsForDryingGoal(rows);
  const evaluation = evaluateDryingGoal(
    readings,
    (materialTargets ?? {}) as Record<string, number>,
    pickReferenceReadings(rows),
  );
  const valid = rows.filter((row) => !row.invalidatedAt);
  const referenceCount = valid.filter((row) => row.isBaseline).length;
  const monitoringPointCount = valid.filter(
    (row) => row.isMonitoringPoint && !row.isBaseline,
  ).length;

  const outstanding: string[] = [];
  if (readings.length === 0) outstanding.push("No moisture readings recorded yet.");
  if (evaluation.failing.length > 0) {
    outstanding.push(dryingGoalProgressMessage(evaluation.failing.length));
  }
  if (referenceCount === 0) outstanding.push(REFERENCE_MISSING);
  if (monitoringPointCount === 0) outstanding.push(MONITORING_POINT_MISSING);

  return {
    readings,
    evaluation,
    referenceCount,
    monitoringPointCount,
    /** Everything still to do, in plain words. Empty when the goal is met. */
    outstanding,
    met: outstanding.length === 0,
  };
}

export type DryingJudgement = ReturnType<typeof judgeDrying>;

const covered = (snapshot: unknown): string[] | null =>
  Array.isArray(snapshot)
    ? snapshot
        .map((row) => `${row?.id}|${row?.moistureLevel}|${row?.target}`)
        .sort()
    : null;

/**
 * True when the readings that count now are the ones the sign-off was made on.
 * An added, corrected or withdrawn reading, or a new reference, makes it false.
 */
export function signOffCovers(finalReadingsSnapshot: unknown, now: DryingJudgement): boolean {
  const then = covered(finalReadingsSnapshot);
  return then !== null && then.join("\n") === covered(now.evaluation.snapshot)!.join("\n");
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
