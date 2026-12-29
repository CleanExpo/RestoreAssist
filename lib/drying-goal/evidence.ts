/**
 * RA-8804: what a drying sign-off needs, and which readings it covers.
 *
 * The sign-off and the claim's "Certify drying" step both judge the readings
 * here, so the screen can never record a sign-off the claim would refuse.
 */
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import {
  canCompare,
  dryingGoalProgressMessage,
  evaluateDryingGoal,
  pickReferenceReadings,
  referencedSurfaceCount,
  type DryingGoal,
  type GoalStatus,
} from "@/lib/iicrc-dry-standards";
import {
  countMonitoringPoints,
  latestMonitoringReadingsForDryingGoal,
  scalesUsed,
} from "@/lib/moisture/latest-monitoring-readings";
import { currentReadings, judgeReadings } from "@/lib/moisture/judged-readings";
import { isMoistureContentUnit, meterScale } from "@/lib/moisture/units";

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
export const REFERENCE_ON_OTHER_SCALE =
  "Some readings and their reference were taken on different meter scales, so they can't be compared. Take a reference reading on the same scale.";
export const REFERENCE_NEEDED_FOR_MATERIAL =
  "Some materials have no guide value, so they can't be compared yet. Take a reference reading of the same material in an unaffected area.";
export const READING_UNPLACED =
  "Some readings can't be matched to one point on the plan, so we can't tell what they say about it. Pin any that aren't on the plan, and delete any pinned between two points.";
export const SCALE_NOT_RECORDED =
  "Both meter scales are in use on this job and some readings don't say which one they were taken on, so we can't tell what they mean. Read those points again with the scale recorded, then delete the readings without one.";
export const MONITORING_POINT_MISSING =
  "Mark at least one moisture reading as a monitoring point.";
export const SIGN_OFF_OUT_OF_DATE =
  "The readings have changed since drying was signed off. Sign off again.";
export const SIGN_OFF_UNPROVEN =
  "Drying was signed off before we kept a record of the readings behind it, so we can't show what it covered. Check the readings, then sign off again.";
export const READINGS_CHANGED_SINCE_MET =
  "The readings have changed since the drying goal was met. Check the latest ones, then sign off.";
export const READINGS_CHANGED_WHILE_SIGNING =
  "The readings changed while you were signing, so nothing was recorded. Check the latest readings, then sign off again.";

/** What to do about readings that can't be held to a goal, one line for each reason. */
export const whyNotCompared = (goals: ReadonlyArray<DryingGoal>): string[] =>
  [
    goals.some((goal) => goal.otherScale) && REFERENCE_ON_OTHER_SCALE,
    goals.some((goal) => goal.noGuide) && REFERENCE_NEEDED_FOR_MATERIAL,
    goals.some((goal) => goal.unplaced) && READING_UNPLACED,
  ].filter((reason) => reason !== false);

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
  const references = pickReferenceReadings(rows);
  const readings = latestMonitoringReadingsForDryingGoal(rows);
  const evaluation = evaluateDryingGoal(
    readings,
    (materialTargets ?? {}) as Record<string, number>,
    references,
  );
  const referenceCount = referencedSurfaceCount(references);
  const monitoringPointCount = countMonitoringPoints(rows);

  const outstanding: string[] = [];
  if (readings.length === 0) outstanding.push("No moisture readings recorded yet.");
  if (evaluation.failing.length > 0) {
    outstanding.push(dryingGoalProgressMessage(evaluation.failing.length));
  }
  if (referenceCount === 0) outstanding.push(REFERENCE_MISSING);
  const { notCompared } = evaluation;
  const held = [...evaluation.failing, ...notCompared.map(({ reading }) => reading)];
  if (scalesUsed(rows) > 1 && held.some((r) => !meterScale(r.unit))) {
    outstanding.push(SCALE_NOT_RECORDED);
  }
  outstanding.push(...whyNotCompared(notCompared.map(({ goal }) => goal)));
  if (monitoringPointCount === 0) outstanding.push(MONITORING_POINT_MISSING);

  // The floor tells two rooms of the same name apart.
  const floors = new Map(rows.map((row) => [row.id, row.sketchRoom?.floorNumber]));

  return {
    /** Everything the judgement was made on. */
    evidence: { rows, materialTargets },
    readings,
    evaluation,
    failing: evaluation.failing.map((gap) => ({ ...gap, floor: floors.get(gap.id ?? "") ?? null })),
    referenceCount,
    /** Points with nothing to hold them to yet. */
    notComparedCount: notCompared.length,
    monitoringPointCount,
    /** Everything still to do, in plain words. Empty when the goal is met. */
    outstanding,
    met: outstanding.length === 0,
  };
}

export type DryingJudgement = ReturnType<typeof judgeDrying>;

/**
 * Names the exact evidence being judged: every valid moisture reading, in full,
 * and the goals set for the job. Any added, corrected, moved, re-marked or
 * withdrawn reading gives a new version, references and monitoring points
 * included, so no rule about "which change matters" can be forgotten.
 *
 * The screen sends it back with the sign-off, so nobody signs for a reading
 * they haven't been shown.
 */
export function evidenceVersion({ evidence }: DryingJudgement): string {
  const rows = evidence.rows
    .filter((row) => !row.invalidatedAt)
    .map((row) =>
      JSON.stringify([
        row.id,
        row.location,
        row.surfaceType,
        row.depth,
        row.sketchRoomId,
        row.sketchRoom?.floorNumber,
        row.mapX,
        row.mapY,
        row.unit,
        row.moistureLevel,
        row.isBaseline,
        row.isMonitoringPoint,
        row.recordedAt,
      ]),
    )
    .sort();
  const targets = Object.entries((evidence.materialTargets ?? {}) as Record<string, number>)
    .map((target) => JSON.stringify(target))
    .sort();
  return createHash("sha256").update(JSON.stringify([rows, targets])).digest("hex");
}

/** One reading the signer puts their name to. */
export interface AttestedReading {
  id: string;
  /** A reference sets a goal; a point has to meet one. */
  kind: "reference" | "point";
  location: string;
  surfaceType: string;
  depth: string;
  floor: number | null;
  mapX: number | null;
  mapY: number | null;
  moistureLevel: number;
  unit: string | null;
  unitAssumed?: true;
  recordedAt: string;
  /** What the point is held to; null for a reference. */
  goal: number | null;
  /** Null for a reference. */
  status: GoalStatus | null;
}

/**
 * The readings a sign-off is made on, for the signer to see: every valid
 * reference, then the newest reading of every point.
 */
export function attestedReadings({ evidence }: DryingJudgement): AttestedReading[] {
  const judged = judgeReadings(evidence.rows, evidence.materialTargets);
  return [
    ...judged.readings.filter((r) => r.role === "reference"),
    ...currentReadings(judged),
  ].map(({ row, role, goal, status }) => ({
    id: row.id,
    kind: role === "reference" ? "reference" : "point",
    location: row.location,
    surfaceType: row.surfaceType,
    depth: row.depth,
    floor: row.sketchRoom?.floorNumber ?? null,
    mapX: row.mapX,
    mapY: row.mapY,
    moistureLevel: row.moistureLevel,
    unit: row.unit,
    ...(row.unitAssumed && { unitAssumed: true as const }),
    recordedAt: row.recordedAt.toISOString(),
    goal: goal && canCompare(goal) ? goal.target : null,
    status,
  }));
}

/**
 * What is stored with a sign-off: the readings judged, their version, and
 * everything the signer was shown. A reading or a reference can be edited or
 * removed later, so the record has to hold its own copy of both.
 */
export function signOffRecord(judged: DryingJudgement): Prisma.InputJsonObject {
  return {
    version: evidenceVersion(judged),
    evidence: attestedReadings(judged) as unknown as Prisma.InputJsonValue,
    readings: judged.evaluation.snapshot as unknown as Prisma.InputJsonValue,
  };
}

/**
 * True when the goal is still met on the very evidence the sign-off was made
 * on. A record from before versions were kept can't say what it covered, so it
 * needs a new sign-off.
 */
export function signOffCovers(finalReadingsSnapshot: unknown, now: DryingJudgement): boolean {
  return now.met && signedVersion(finalReadingsSnapshot) === evidenceVersion(now);
}

const signedVersion = (finalReadingsSnapshot: unknown) =>
  (finalReadingsSnapshot as { version?: unknown } | null | undefined)?.version;

/**
 * Why a sign-off no longer counts. One from before versions were kept proves
 * nothing about a change, so it must never be reported as one.
 */
export const signOffLapsedBecause = (finalReadingsSnapshot: unknown): string =>
  signedVersion(finalReadingsSnapshot) ? SIGN_OFF_OUT_OF_DATE : SIGN_OFF_UNPROVEN;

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
