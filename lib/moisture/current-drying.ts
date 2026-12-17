/**
 * Return-visit round: where the job's drying stands now, for the drying-goal
 * certificate. One function, run once to answer and again under the job lock
 * just before certifying, so what is certified is what is stored.
 *
 *  - Readings on a REMOVED point (material cut out) leave the evaluation;
 *    their history stays.
 *  - Every ACTIVE or STOPPED point needs a valid reading: one unmeasured point, or one
 *    whose readings were all invalidated, keeps the goal open.
 *  - No visit may be open: an open round can still change (a removal undone,
 *    a reading replaced), so a certificate waits until it is submitted.
 *
 * The client drying view (lib/portal/drying-timeline.ts) words the same result
 * per area, through assessAreaDrying below, so it can never call a job dry that
 * the certificate would refuse.
 */
import type { Prisma } from "@prisma/client";
import { evaluateDryingGoal, pickReferenceReadings } from "@/lib/iicrc-dry-standards";
import { plainRoomName } from "./point-area";
import { readingMatchesArea } from "./reading-room-join";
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
  point: { select: { status: true, room: true } },
  sketchRoomId: true,
  sketchRoom: { select: { name: true } },
} as const;

/** The points a certificate needs a reading for. */
const REQUIRED_POINTS = {
  where: { status: { in: ["ACTIVE", "STOPPED"] } },
  select: {
    id: true,
    room: true,
    position: true,
    material: true,
    sketchRoomId: true,
    sketchRoom: { select: { name: true } },
  },
  orderBy: [{ room: "asc" }, { createdAt: "asc" }],
} satisfies Prisma.Inspection$moisturePointsArgs;

/** What assessCurrentDrying needs, selected as part of a job. */
export const CURRENT_DRYING_JOB_SELECT = {
  moistureReadings: { where: { invalidatedAt: null }, select: CURRENT_DRYING_READING_SELECT },
  moisturePoints: REQUIRED_POINTS,
  siteVisits: { where: { submittedAt: null }, select: { visitNumber: true }, take: 1 },
} satisfies Prisma.InspectionSelect;

export type CurrentDryingRow = Prisma.MoistureReadingGetPayload<{
  select: typeof CURRENT_DRYING_READING_SELECT;
}>;
export type ActivePoint = {
  id: string;
  room: string;
  position: string | null;
  material: string;
  sketchRoomId?: string | null;
  sketchRoom?: { name: string } | null;
};

export function assessCurrentDrying(
  rows: CurrentDryingRow[],
  requiredPoints: ActivePoint[],
  materialTargets: Record<string, number>,
  openVisit: { visitNumber: number } | null = null,
) {
  const readings = latestMonitoringReadingsForDryingGoal(
    rows.filter((r) => r.point?.status !== "REMOVED"),
  );
  const read = new Set(readings.map((r) => r.pointId).filter(Boolean));
  const unreadPoints = requiredPoints.filter((p) => !read.has(p.id));
  const references = pickReferenceReadings(rows);
  const evaluation = evaluateDryingGoal(readings, materialTargets, references);
  const failing = readings.filter(
    (r) => evaluateDryingGoal([r], materialTargets, references).failing.length > 0,
  );
  return {
    readings,
    /** The readings above their goal. */
    failing,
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

export interface AreaDrying {
  areaId: string;
  /**
   * "dry" only when nothing on the job that still holds the certificate back
   * could be in this area. "not-confirmed": this area's own readings are dry,
   * but something wet or unread has no known area, or a visit is still open.
   */
  state: "dry" | "wet" | "awaiting-reading" | "not-confirmed";
  /** This area's readings above their goal. */
  failing: CurrentDryingRow[];
}

type Spot = {
  room: string;
  sketchRoomId?: string | null;
  sketchRoom?: { name: string } | null;
};
type Area = { id: string; roomZoneId: string };

const joinInput = (spot: Spot) => ({
  location: plainRoomName(spot.room),
  sketchRoomId: spot.sketchRoomId,
  sketchRoom: spot.sketchRoom && { name: plainRoomName(spot.sketchRoom.name) },
});

/**
 * Areas a spot could be in: any its drawn room or its room text names. Used for
 * what is wet or unread, where holding back one area too many is safe.
 */
function possibleAreas(spot: Spot, areas: Area[]): string[] {
  const drawn = joinInput(spot);
  const typed = { ...drawn, sketchRoomId: null };
  return areas
    .filter((a) => {
      const area = { roomZoneId: plainRoomName(a.roomZoneId) };
      return readingMatchesArea(drawn, area) || readingMatchesArea(typed, area);
    })
    .map((a) => a.id);
}

/**
 * The one area a spot is evidence for. A drawn room decides alone. Otherwise the
 * text must begin with the area's name, the longest such name winning, so "Shed
 * adjoining Kitchen" never stands in for a reading in the Kitchen.
 */
function provenAreas(spot: Spot, areas: Area[]): string[] {
  const input = joinInput(spot);
  const named = areas
    .map((a) => ({ id: a.id, name: plainRoomName(a.roomZoneId) }))
    .filter(({ name }) => readingMatchesArea(input, { roomZoneId: name }));
  if (input.sketchRoomId) return named.map((a) => a.id);
  const text = input.location.toLowerCase();
  const leading = named.filter((a) => text.startsWith(a.name.toLowerCase()));
  const longest = Math.max(0, ...leading.map((a) => a.name.length));
  return leading.filter((a) => a.name.length === longest).map((a) => a.id);
}

/**
 * The certificate's result, per affected area. Naming an area only decides
 * where a spot is shown. It never decides whether something is dry: whatever is
 * wet or unread and cannot be placed holds back every area. So every area is
 * "dry" exactly when the certificate's own check is met.
 * An area with no reading of its own is left out: another room's reading is
 * never evidence that it is dry.
 */
export function assessAreaDrying(
  current: CurrentDrying,
  areas: { id: string; roomZoneId: string }[],
): AreaDrying[] {
  const at = (spot: Spot) => possibleAreas(spot, areas);
  const roomOf = (r: CurrentDryingRow) => ({ ...r, room: r.point?.room ?? r.location });
  const measured = new Set(current.readings.flatMap((r) => provenAreas(roomOf(r), areas)));
  const wet = current.failing.map((reading) => ({ reading, areaIds: at(roomOf(reading)) }));
  const unread = current.unreadPoints.map(at);
  const heldBack =
    current.openVisit !== null ||
    wet.some((w) => w.areaIds.length === 0) ||
    unread.some((ids) => ids.length === 0);

  return areas.flatMap(({ id }): AreaDrying[] => {
    const failing = wet.filter((w) => w.areaIds.includes(id)).map((w) => w.reading);
    if (failing.length > 0) return [{ areaId: id, state: "wet", failing }];
    if (unread.some((ids) => ids.includes(id))) return [{ areaId: id, state: "awaiting-reading", failing }];
    if (!measured.has(id)) return [];
    return [{ areaId: id, state: heldBack ? "not-confirmed" : "dry", failing }];
  });
}

export async function loadCurrentDrying(
  db: Pick<Prisma.TransactionClient, "moistureReading" | "moisturePoint" | "siteVisit">,
  inspectionId: string,
  materialTargets: Record<string, number>,
): Promise<CurrentDrying> {
  const [rows, requiredPoints, openVisit] = await Promise.all([
    db.moistureReading.findMany({ where: { inspectionId }, select: CURRENT_DRYING_READING_SELECT }),
    db.moisturePoint.findMany({
      ...REQUIRED_POINTS,
      where: { inspectionId, ...REQUIRED_POINTS.where },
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
