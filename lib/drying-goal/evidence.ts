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
 * that answer is kept with the sign-off. Without a pin, "the same point" is only
 * as exact as the words typed, so the wet readings it replaced are shown too.
 *
 * A permanent monitoring point (return-visit rounds) is the exact same place by
 * definition, so nobody is asked. On a job with points:
 *  - material that was cut out (a REMOVED point) has nothing left to dry;
 *  - every other point needs a valid reading;
 *  - no visit may be open, on any job: an open round can still change.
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
  affectedArea: true,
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
  pointId: true,
  point: { select: { room: true, status: true } },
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
  /**
   * The points that need a reading, and any visit not submitted yet. Filled by
   * loadDryingEvidence, which every sign-off and every check of one goes
   * through. A view that only describes readings may leave it out.
   */
  round?: { points: MonitoringPoint[]; openVisitNumber: number | null };
}

/** A permanent monitoring point that still counts. */
export interface MonitoringPoint {
  id: string;
  room: string;
  position: string | null;
}

/** "Hallway (north wall)": how a technician named the point. */
const pointName = ({ room, position }: MonitoringPoint) => (position ? `${room} (${position})` : room);

/** The material was cut out: its readings are history, not something to dry. */
const isRemoved = (row: DryingReading) => row.point?.status === "REMOVED";

export const REFERENCE_MISSING =
  "Add a moisture reference reading from an unaffected area.";
export const REFERENCE_NEEDED =
  "Some readings have nothing to be compared with. Take a reference reading of the same material, on the same meter scale, in an unaffected area.";
export const SCALE_NOT_RECORDED =
  "Some readings on this job say which meter scale they were taken on and some don't, so they can't be compared. Read those points again with the scale recorded, then remove the readings without one.";
export const MEASURED_AGAIN_NEEDED =
  "Some earlier readings above goal have a later reading nearby. For each one, say which later reading measured that point again.";
export const MEASURED_AGAIN_SHARED =
  "One later reading stands in for two different rooms or areas, but it can only have measured one of them. Read each one again.";
export const REFERENCE_ALSO_MEASURED =
  "A reading is marked as both a reference and a monitoring point. It can't set its own goal, so it counts as a point. Take the reference again in an unaffected area.";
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

/** Two names typed for one place, whatever the case or spacing. */
export const sameName = (a: string | null | undefined, b: string | null | undefined) =>
  words(a) === words(b);

/** The words alone, so "Hall: west" and "Hall - west" both name the Hall. */
const bareWords = (text: string) => ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;

/** A humidity or temperature reading says nothing about how wet a material is. */
export const isMoisture = (row: DryingReading) =>
  isMoistureContentUnit(row.unit) || meterScale(row.unit) !== null;

/** What loadDryingEvidence reads. */
export type DryingEvidenceDb = Pick<
  PrismaClient,
  "moistureReading" | "sketchRoom" | "moisturePoint" | "siteVisit"
>;

export async function loadDryingEvidence(
  db: DryingEvidenceDb,
  inspectionId: string,
): Promise<DryingEvidence> {
  const rows = await db.moistureReading.findMany({
    where: { inspectionId },
    select: DRYING_READING_SELECT,
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const points = await db.moisturePoint.findMany({
    where: { inspectionId, status: { in: ["ACTIVE", "STOPPED"] } },
    select: { id: true, room: true, position: true },
    orderBy: [{ room: "asc" }, { createdAt: "asc" }],
  });
  const openVisit = await db.siteVisit.findFirst({
    where: { inspectionId, submittedAt: null },
    select: { visitNumber: true },
  });
  return {
    rows,
    sharedRoomNames: await loadSharedRoomNames(db, inspectionId),
    round: { points, openVisitNumber: openVisit?.visitNumber ?? null },
  };
}

/** Room names that two rooms on this job's sketches share. */
export async function loadSharedRoomNames(
  db: Pick<DryingEvidenceDb, "sketchRoom">,
  inspectionId: string,
): Promise<string[]> {
  const rooms = await db.sketchRoom.findMany({
    where: { sketch: { inspectionId } },
    select: { name: true },
  });
  return sharedRoomNamesOf(rooms);
}

/** The same, for rooms already loaded. */
export function sharedRoomNamesOf(rooms: ReadonlyArray<{ name: string }>): string[] {
  const seen = new Map<string, number>();
  for (const { name } of rooms) seen.set(words(name), (seen.get(words(name)) ?? 0) + 1);
  return [...seen].filter(([name, n]) => name && n > 1).map(([name]) => name).sort();
}

/**
 * Newest first. Two readings taken at the same time put the wetter one first:
 * the order they reached the server says nothing about which came later.
 */
const newestFirst = (a: DryingReading, b: DryingReading) =>
  b.recordedAt.getTime() - a.recordedAt.getTime() || b.moistureLevel - a.moistureLevel;

const sameTime = (a: DryingReading, b: DryingReading) =>
  a.recordedAt.getTime() === b.recordedAt.getTime();

/** The guide's entry for a material the guide itself names, and nothing looser. */
const guideEntry = (row: DryingReading) => {
  const typed = words(row.surfaceType);
  return MOISTURE_GUIDE_VALUES.find(
    (g) => g.material !== "other" && (g.material === typed || words(g.label) === typed),
  );
};

/** One name per material: "Timber / Hardwood" and "timber" are the same entry. */
const surface = (row: DryingReading) => guideEntry(row)?.material ?? words(row.surfaceType);

/** What the judge takes as one kind of reading: place, depth, material and meter scale. */
export const readingKind = (row: DryingReading) =>
  JSON.stringify([words(row.location), words(row.depth), surfaceAndScale(row)]);

/** The guide's own name for a reading's material, or the name as typed. */
export const materialOf = (row: DryingReading) => surface(row);

const surfaceAndScale = (row: DryingReading) =>
  JSON.stringify([surface(row), meterScale(row.unit)]);

function guideFor(row: DryingReading, stored: Record<string, number>): number | null {
  const guide = guideEntry(row);
  // The guide's values are moisture content. They say nothing about a WME reading.
  if (!guide || meterScale(row.unit) === "WME") return null;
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
  /** Earlier readings above goal that this one, wet or dry, replaced with no pin to prove it. */
  replaced: DryingReading[];
}

export function judgeDrying(
  evidence: DryingEvidence,
  materialTargets: unknown,
  measuredAgain: MeasuredAgain = {},
) {
  const recorded = evidence.rows.filter(isMoisture);
  const rows = recorded.filter((row) => !row.invalidatedAt);
  const stored = (materialTargets ?? {}) as Record<string, number>;
  // Once any reading names its scale, one that doesn't could be on either.
  // Withdrawing that reading doesn't say which scale the others were on.
  const scaleInUse = recorded.some((row) => meterScale(row.unit));
  const scaleUnclear = (row: DryingReading) => scaleInUse && !meterScale(row.unit);

  // A point being dried can't be the dry material it is held to.
  const isReference = (row: DryingReading) => row.isBaseline && !row.isMonitoringPoint;
  const references = new Map<string, DryingReading>();
  const referencedSurfaces = new Set<string>();
  const measured: DryingReading[] = [];
  for (const row of [...rows].sort(newestFirst)) {
    if (isRemoved(row)) continue;
    if (!isReference(row)) measured.push(row);
    else if (surface(row)) {
      // Known to have a goal of its own, even when nobody recorded its scale.
      referencedSurfaces.add(surface(row));
      if (scaleUnclear(row)) continue;
      const kept = references.get(surfaceAndScale(row));
      // Two references taken at the same time: the drier one is the stricter goal.
      if (!kept || (sameTime(kept, row) && row.moistureLevel < kept.moistureLevel)) {
        references.set(surfaceAndScale(row), row);
      }
    }
  }

  /** A typed name that two rooms share doesn't say which room was measured. */
  const roomUnclear = (row: DryingReading) =>
    !row.sketchRoomId &&
    evidence.sharedRoomNames.some((name) => bareWords(row.location).includes(bareWords(name)));

  const placeOf = (row: DryingReading) =>
    JSON.stringify([
      row.sketchRoomId,
      words(row.location),
      words(row.depth),
      surfaceAndScale(row),
      row.mapX,
      row.mapY,
    ]);
  // Readings someone has sorted into different areas are not at one place.
  const areasAt = new Map<string, Set<string>>();
  for (const row of measured) {
    if (!words(row.affectedArea)) continue;
    const place = placeOf(row);
    areasAt.set(place, (areasAt.get(place) ?? new Set()).add(words(row.affectedArea)));
  }
  /** Each point's readings, newest first. */
  const readingsAt = new Map<string, DryingReading[]>();
  for (const row of measured) {
    const place = placeOf(row);
    const areasDiffer = (areasAt.get(place)?.size ?? 0) > 1;
    // A permanent point is its own place, whatever the words on the reading. One
    // depth or meter scale still never stands in for another.
    const key = row.pointId
      ? JSON.stringify(["point", row.pointId, words(row.depth), surfaceAndScale(row)])
      : roomUnclear(row)
        ? row.id
        : JSON.stringify([place, areasDiffer && words(row.affectedArea)]);
    readingsAt.set(key, [...(readingsAt.get(key) ?? []), row]);
  }

  /** Every reading each point stands for: its own, and the ones it replaced. */
  const standsFor = new Map<string, DryingReading[]>();
  const points: JudgedPoint[] = [...readingsAt.values()].map((all) => {
    const [row, ...earlier] = all;
    standsFor.set(row.id, all);
    const reference = references.get(surfaceAndScale(row));
    let goal: JudgedPoint["goal"] = null;
    if (scaleUnclear(row)) goal = null;
    else if (reference) goal = { target: reference.moistureLevel, basis: "reference" };
    // A reference on the other scale, or on one nobody recorded, means this material needs one on this scale.
    else if (!referencedSurfaces.has(surface(row))) {
      const target = guideFor(row, stored);
      if (target !== null) goal = { target, basis: "guide" };
    }
    const target = goal?.target ?? -Infinity;
    const atGoal = row.moistureLevel <= target;
    const pinned = Boolean(row.pointId) || (row.mapX !== null && row.mapY !== null);
    return {
      row,
      goal,
      status: goal === null ? "not-compared" : atGoal ? "at-goal" : "above-goal",
      later: [],
      measuredAgainBy: null,
      replaced: goal && !pinned ? earlier.filter((r) => r.moistureLevel > target) : [],
    };
  });

  for (const point of points) {
    if (point.status !== "above-goal") continue;
    point.later = points
      .filter(({ row, status }) => status === "at-goal" && mayBeSamePoint(point.row, row))
      .map(({ row }) => row.id);
  }
  const answered = new Map<string, JudgedPoint[]>();
  for (const point of points) {
    const by = Object.hasOwn(measuredAgain, point.row.id) ? measuredAgain[point.row.id] : null;
    if (point.status === "above-goal" && by && point.later.includes(by)) {
      answered.set(by, [...(answered.get(by) ?? []), point]);
    }
  }
  // One reading can't have measured two rooms or areas, so those answers clear
  // nothing. The readings it replaced without being asked count as well.
  let sharedAcrossRooms = false;
  for (const [by, earlier] of answered) {
    const covered = [by, ...earlier.map(({ row }) => row.id)].flatMap((id) => standsFor.get(id) ?? []);
    const differ = (of: (row: DryingReading) => string | null) =>
      new Set(covered.map(of).filter(Boolean)).size > 1;
    if (differ((row) => row.sketchRoomId) || differ((row) => words(row.affectedArea))) {
      sharedAcrossRooms = true;
      continue;
    }
    for (const point of earlier) {
      point.status = "measured-again";
      point.measuredAgainBy = by;
    }
  }

  const above = points.filter((p) => p.status === "above-goal");
  const notCompared = points.filter((p) => p.status === "not-compared");
  const monitoringPointCount = measured.filter((row) => row.isMonitoringPoint).length;
  const read = new Set(measured.map((row) => row.pointId));
  const unreadPoints = (evidence.round?.points ?? []).filter((point) => !read.has(point.id));
  const openVisitNumber = evidence.round?.openVisitNumber ?? null;

  const outstanding: string[] = [];
  if (points.length === 0) outstanding.push("No moisture readings recorded yet.");
  const stillWet = above.filter((p) => p.later.length === 0);
  if (stillWet.length > 0) outstanding.push(dryingGoalProgressMessage(stillWet.length));
  if (sharedAcrossRooms) outstanding.push(MEASURED_AGAIN_SHARED);
  else if (stillWet.length < above.length) outstanding.push(MEASURED_AGAIN_NEEDED);
  if (references.size === 0) outstanding.push(REFERENCE_MISSING);
  if (outstanding.length > 0 && rows.some((row) => row.isBaseline && row.isMonitoringPoint)) {
    outstanding.push(REFERENCE_ALSO_MEASURED);
  }
  if (notCompared.some((p) => scaleUnclear(p.row))) outstanding.push(SCALE_NOT_RECORDED);
  if (notCompared.some((p) => !scaleUnclear(p.row))) outstanding.push(REFERENCE_NEEDED);
  if (monitoringPointCount === 0) outstanding.push(MONITORING_POINT_MISSING);
  if (unreadPoints.length > 0) {
    outstanding.push(`No valid reading yet: ${unreadPoints.map(pointName).join(", ")}.`);
  }
  if (openVisitNumber !== null) {
    outstanding.push(`Visit ${openVisitNumber} has not been submitted. Submit it first.`);
  }

  const used = new Set(points.map((p) => p.goal?.basis));
  return {
    evidence,
    materialTargets: stored,
    references: [...references.values()],
    points,
    above,
    bases: (["reference", "guide"] as const).filter((basis) => used.has(basis)),
    monitoringPointCount,
    unreadPoints,
    /** Everything still to do, in plain words. Empty when the goal is met. */
    outstanding,
    met: outstanding.length === 0,
  };
}

export type DryingJudgement = ReturnType<typeof judgeDrying>;

/** Same place, material, depth and scale, taken later. Only a person can say it is the same point. */
function mayBeSamePoint(earlier: DryingReading, later: DryingReading): boolean {
  const bothLinked = Boolean(earlier.sketchRoomId && later.sketchRoomId);
  const [areaThen, areaNow] = [words(earlier.affectedArea), words(later.affectedArea)];
  // Two permanent points are two places, whatever they are called.
  if (earlier.pointId && later.pointId && earlier.pointId !== later.pointId) return false;
  return (
    (!areaThen || !areaNow || areaThen === areaNow) &&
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
        row.affectedArea,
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
        // Only for a reading on a permanent point: every sign-off made before
        // there were points keeps the version it was signed with.
        ...(row.pointId ? [row.pointId, isRemoved(row)] : []),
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
  area: string | null;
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
  /** Wet readings this one stands in for, with no pin to show it was the same spot. */
  replaced: Array<{ id: string; area: string | null; moistureLevel: number; unit: string | null; recordedAt: string }>;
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
    area: row.affectedArea,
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
    replaced: (point?.replaced ?? []).map((r) => ({
      id: r.id,
      area: r.affectedArea,
      moistureLevel: r.moistureLevel,
      unit: r.unit,
      recordedAt: r.recordedAt.toISOString(),
    })),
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
