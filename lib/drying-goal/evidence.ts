/**
 * RA-8804: what a drying sign-off needs, and which readings it covers.
 *
 * The sign-off and the claim's "Certify drying" step both judge the readings
 * here, so the screen can never record a sign-off the claim would refuse.
 *
 * The rule fails safe. A later reading replaces an earlier one only at the very
 * same point: same room, place, material, depth, meter scale and pin. Anything
 * less certain is never guessed. The earlier reading stays on the list until
 * the person signing says which later reading measured that point again, and
 * that answer is kept with the sign-off.
 */
import { createHash } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import {
  MOISTURE_GUIDE_VALUES,
  dryingGoalProgressMessage,
  type DryingGoalBasis,
} from "@/lib/iicrc-dry-standards";
import { isMoistureContentUnit, meterScale } from "@/lib/moisture/units";

export const DRYING_READING_SELECT = {
  id: true,
  location: true,
  surfaceType: true,
  depth: true,
  sketchRoomId: true,
  sketchRoom: { select: { name: true, floorNumber: true } },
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

export type DryingReading = Prisma.MoistureReadingGetPayload<{
  select: typeof DRYING_READING_SELECT;
}>;

/** An earlier reading's id, and the later reading that measured its point again. */
export type MeasuredAgain = Record<string, string>;

export interface DryingEvidence {
  rows: DryingReading[];
  /** Room names that more than one room on the plan has. */
  sharedRoomNames: string[];
}

export const REFERENCE_MISSING =
  "Add a moisture reference reading from an unaffected area.";
export const REFERENCE_NEEDED =
  "Some readings have nothing to be compared with. Take a reference reading of the same material, on the same meter scale, in an unaffected area.";
export const SCALE_NOT_RECORDED =
  "Both meter scales are in use on this job and some readings don't say which one they were taken on. Read those points again with the scale recorded, then remove the readings without one.";
export const MEASURED_AGAIN_NEEDED =
  "Some earlier readings above goal have a later reading nearby. For each one, say which later reading measured that point again.";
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

const words = (text: string | null | undefined) =>
  (text ?? "").trim().toLowerCase().replace(/\s+/g, " ");

/** A humidity or temperature reading says nothing about how wet a material is. */
const isMoisture = (row: DryingReading) =>
  isMoistureContentUnit(row.unit) || meterScale(row.unit) !== null;

type Db = Pick<PrismaClient, "moistureReading" | "sketchRoom">;

export async function loadDryingEvidence(db: Db, inspectionId: string): Promise<DryingEvidence> {
  const rows = await db.moistureReading.findMany({
    where: { inspectionId },
    select: DRYING_READING_SELECT,
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const rooms = await db.sketchRoom.findMany({
    where: { sketch: { inspectionId } },
    select: { name: true },
  });
  const seen = new Map<string, number>();
  for (const { name } of rooms) seen.set(words(name), (seen.get(words(name)) ?? 0) + 1);
  return {
    rows,
    sharedRoomNames: [...seen].filter(([name, n]) => name && n > 1).map(([name]) => name).sort(),
  };
}

/** Newest first. Two readings with the same times put the wetter one first. */
const newestFirst = (a: DryingReading, b: DryingReading) =>
  b.recordedAt.getTime() - a.recordedAt.getTime() ||
  b.createdAt.getTime() - a.createdAt.getTime() ||
  b.moistureLevel - a.moistureLevel;

const sameTimes = (a: DryingReading, b: DryingReading) =>
  a.recordedAt.getTime() === b.recordedAt.getTime() &&
  a.createdAt.getTime() === b.createdAt.getTime();

const surfaceAndScale = (row: DryingReading) =>
  JSON.stringify([words(row.surfaceType), meterScale(row.unit)]);

/** The guide for a material the guide itself names, and nothing looser. */
function guideFor(row: DryingReading, stored: Record<string, number>): number | null {
  const surface = words(row.surfaceType);
  const guide = MOISTURE_GUIDE_VALUES.find(
    (g) => g.material !== "other" && (g.material === surface || words(g.label) === surface),
  );
  if (!guide) return null;
  const kept = stored[guide.material];
  return typeof kept === "number" && Number.isFinite(kept) ? kept : guide.dryThreshold;
}

export interface JudgedPoint {
  row: DryingReading;
  /** What the point is held to; null when there is nothing to hold it to. */
  goal: { target: number; basis: DryingGoalBasis } | null;
  status: "at-goal" | "above-goal" | "not-compared" | "measured-again";
  /** Later readings at goal that may have measured this point again. */
  later: string[];
  measuredAgainBy: string | null;
}

export function judgeDrying(
  evidence: DryingEvidence,
  materialTargets: unknown,
  measuredAgain: MeasuredAgain = {},
) {
  const rows = evidence.rows.filter((row) => isMoisture(row) && !row.invalidatedAt);
  const stored = (materialTargets ?? {}) as Record<string, number>;
  const bothScales = new Set(rows.map((r) => meterScale(r.unit)).filter(Boolean)).size > 1;
  const scaleUnclear = (row: DryingReading) => bothScales && !meterScale(row.unit);

  const references = new Map<string, DryingReading>();
  const measured: DryingReading[] = [];
  for (const row of [...rows].sort(newestFirst)) {
    if (!row.isBaseline) measured.push(row);
    else if (!scaleUnclear(row) && words(row.surfaceType)) {
      const kept = references.get(surfaceAndScale(row));
      // Two references with the same times: the drier one is the stricter goal.
      if (!kept || (sameTimes(kept, row) && row.moistureLevel < kept.moistureLevel)) {
        references.set(surfaceAndScale(row), row);
      }
    }
  }
  const referencedSurfaces = new Set([...references.values()].map((r) => words(r.surfaceType)));

  /** A typed name that two rooms share doesn't say which room was measured. */
  const roomUnclear = (row: DryingReading) =>
    !row.sketchRoomId &&
    evidence.sharedRoomNames.some((name) => ` ${words(row.location)} `.includes(` ${name} `));

  const newestAt = new Map<string, DryingReading>();
  for (const row of measured) {
    const key = roomUnclear(row)
      ? row.id
      : JSON.stringify([
          row.sketchRoomId,
          words(row.location),
          words(row.depth),
          surfaceAndScale(row),
          row.mapX,
          row.mapY,
        ]);
    if (!newestAt.has(key)) newestAt.set(key, row);
  }

  const points: JudgedPoint[] = [...newestAt.values()].map((row) => {
    const reference = references.get(surfaceAndScale(row));
    let goal: JudgedPoint["goal"] = null;
    if (scaleUnclear(row)) goal = null;
    else if (reference) goal = { target: reference.moistureLevel, basis: "reference" };
    // A reference on the other scale means this material needs one on this scale.
    else if (!referencedSurfaces.has(words(row.surfaceType))) {
      const target = guideFor(row, stored);
      if (target !== null) goal = { target, basis: "guide" };
    }
    const atGoal = goal !== null && row.moistureLevel <= goal.target;
    return {
      row,
      goal,
      status: goal === null ? "not-compared" : atGoal ? "at-goal" : "above-goal",
      later: [],
      measuredAgainBy: null,
    };
  });

  for (const point of points) {
    if (point.status !== "above-goal") continue;
    point.later = points
      .filter(({ row, status }) => status === "at-goal" && mayBeSamePoint(point.row, row))
      .map(({ row }) => row.id);
  }
  for (const point of points) {
    const by = Object.hasOwn(measuredAgain, point.row.id) ? measuredAgain[point.row.id] : null;
    if (point.status === "above-goal" && by && point.later.includes(by)) {
      point.status = "measured-again";
      point.measuredAgainBy = by;
    }
  }

  const above = points.filter((p) => p.status === "above-goal");
  const notCompared = points.filter((p) => p.status === "not-compared");
  const monitoringPointCount = measured.filter((row) => row.isMonitoringPoint).length;

  const outstanding: string[] = [];
  if (points.length === 0) outstanding.push("No moisture readings recorded yet.");
  const stillWet = above.filter((p) => p.later.length === 0);
  if (stillWet.length > 0) outstanding.push(dryingGoalProgressMessage(stillWet.length));
  if (stillWet.length < above.length) outstanding.push(MEASURED_AGAIN_NEEDED);
  if (references.size === 0) outstanding.push(REFERENCE_MISSING);
  if (notCompared.some((p) => scaleUnclear(p.row))) outstanding.push(SCALE_NOT_RECORDED);
  if (notCompared.some((p) => !scaleUnclear(p.row))) outstanding.push(REFERENCE_NEEDED);
  if (monitoringPointCount === 0) outstanding.push(MONITORING_POINT_MISSING);

  const used = new Set(points.map((p) => p.goal?.basis));
  return {
    evidence,
    materialTargets: stored,
    references: [...references.values()],
    points,
    above,
    bases: (["reference", "guide"] as const).filter((basis) => used.has(basis)),
    monitoringPointCount,
    /** Everything still to do, in plain words. Empty when the goal is met. */
    outstanding,
    met: outstanding.length === 0,
  };
}

export type DryingJudgement = ReturnType<typeof judgeDrying>;

/** Same place, material, depth and scale, taken later. Only a person can say it is the same point. */
function mayBeSamePoint(earlier: DryingReading, later: DryingReading): boolean {
  const bothLinked = Boolean(earlier.sketchRoomId && later.sketchRoomId);
  return (
    later.recordedAt.getTime() > earlier.recordedAt.getTime() &&
    words(earlier.depth) === words(later.depth) &&
    surfaceAndScale(earlier) === surfaceAndScale(later) &&
    (bothLinked
      ? earlier.sketchRoomId === later.sketchRoomId
      : words(earlier.location) === words(later.location))
  );
}

/**
 * Names the exact evidence being judged: every moisture reading, withdrawn ones
 * included, and the goals set for the job. Any added, corrected, moved,
 * re-marked or withdrawn reading gives a new version, so no rule about "which
 * change matters" can be forgotten.
 *
 * The screen sends it back with the sign-off, so nobody signs for a reading
 * they haven't been shown.
 */
export function evidenceVersion({ evidence, materialTargets }: DryingJudgement): string {
  const rows = evidence.rows
    .filter(isMoisture)
    .map((row) =>
      JSON.stringify([
        row.id,
        row.location,
        row.surfaceType,
        row.depth,
        row.sketchRoomId,
        row.sketchRoom?.name,
        row.sketchRoom?.floorNumber,
        row.mapX,
        row.mapY,
        row.unit,
        row.moistureLevel,
        row.isBaseline,
        row.isMonitoringPoint,
        row.recordedAt,
        row.invalidatedAt,
      ]),
    )
    .sort();
  const targets = Object.entries(materialTargets)
    .map((target) => JSON.stringify(target))
    .sort();
  return createHash("sha256")
    .update(JSON.stringify([rows, targets, evidence.sharedRoomNames]))
    .digest("hex");
}

/** One reading the signer puts their name to. */
export interface AttestedReading {
  id: string;
  /** A reference sets a goal; a point has to meet one. */
  kind: "reference" | "point";
  location: string;
  room: string | null;
  surfaceType: string;
  depth: string;
  floor: number | null;
  mapX: number | null;
  mapY: number | null;
  moistureLevel: number;
  unit: string | null;
  recordedAt: string;
  /** What the point is held to; null for a reference. */
  goal: number | null;
  basis: DryingGoalBasis | null;
  /** Null for a reference. */
  status: JudgedPoint["status"] | null;
  later: string[];
  measuredAgainBy: string | null;
}

/** Everything the signer is shown: each reference used, then every point. */
export function attestedReadings(judged: DryingJudgement): AttestedReading[] {
  const show = (row: DryingReading, point: JudgedPoint | null): AttestedReading => ({
    id: row.id,
    kind: point ? "point" : "reference",
    location: row.location,
    room: row.sketchRoom?.name ?? null,
    surfaceType: row.surfaceType,
    depth: row.depth,
    floor: row.sketchRoom?.floorNumber ?? null,
    mapX: row.mapX,
    mapY: row.mapY,
    moistureLevel: row.moistureLevel,
    unit: row.unit,
    recordedAt: row.recordedAt.toISOString(),
    goal: point?.goal?.target ?? null,
    basis: point?.goal?.basis ?? null,
    status: point?.status ?? null,
    later: point?.later ?? [],
    measuredAgainBy: point?.measuredAgainBy ?? null,
  });
  return [
    ...judged.references.map((row) => show(row, null)),
    ...judged.points.map((point) => show(point.row, point)),
  ];
}

/**
 * What is stored with a sign-off: the version judged, and everything the signer
 * was shown and answered. A reading can be edited or removed later, so the
 * record has to hold its own copy.
 */
export function signOffRecord(judged: DryingJudgement): Prisma.InputJsonObject {
  const measuredAgain: MeasuredAgain = {};
  for (const { row, measuredAgainBy } of judged.points) {
    if (measuredAgainBy) measuredAgain[row.id] = measuredAgainBy;
  }
  return {
    version: evidenceVersion(judged),
    measuredAgain,
    evidence: attestedReadings(judged) as unknown as Prisma.InputJsonValue,
  };
}

interface SignedRecord {
  version?: unknown;
  measuredAgain?: MeasuredAgain;
}

const signed = (snapshot: unknown) => (snapshot ?? {}) as SignedRecord;

/** Judges the readings as they are now, with the answers given at the last sign-off. */
export const judgeAsSigned = (
  evidence: DryingEvidence,
  materialTargets: unknown,
  finalReadingsSnapshot: unknown,
): DryingJudgement =>
  judgeDrying(evidence, materialTargets, signed(finalReadingsSnapshot).measuredAgain ?? {});

/**
 * True when the goal is still met on the very evidence the sign-off was made
 * on. A record from before versions were kept can't say what it covered, so it
 * needs a new sign-off.
 */
export const signOffCovers = (finalReadingsSnapshot: unknown, now: DryingJudgement): boolean =>
  now.met && signed(finalReadingsSnapshot).version === evidenceVersion(now);

/**
 * Why a sign-off no longer counts. One from before versions were kept proves
 * nothing about a change, so it must never be reported as one.
 */
export const signOffLapsedBecause = (finalReadingsSnapshot: unknown): string =>
  signed(finalReadingsSnapshot).version ? SIGN_OFF_OUT_OF_DATE : SIGN_OFF_UNPROVEN;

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
