/**
 * P2 / V1 P1-2 (D-003) — evaluate drying against the **latest** reading per
 * monitoring point, not every row in history. Baseline (unaffected-area)
 * readings are excluded from the drying-goal pass/fail set.
 */

import { isProgressReading, surfaceKey } from "@/lib/iicrc-dry-standards";
import { isMoistureContentUnit, meterScale } from "@/lib/moisture/units";

export type MoistureReadingRow = {
  id: string;
  location: string;
  surfaceType: string;
  // Required key: a deep and a surface reading are different points, so a
  // reader that forgets to select it must not compile (RA-8804).
  depth: string | null | undefined;
  // Required key too: two rooms can share a name, on different floors say.
  sketchRoomId: string | null | undefined;
  // Required keys too: two pins apart on the plan are two points (0 to 1).
  mapX: number | null | undefined;
  mapY: number | null | undefined;
  moistureLevel: number;
  // Required key: a reading on one meter scale never replaces one on another.
  unit: string | null | undefined;
  // Required keys (RA-8508 review): readers select both, or pass null when
  // their query already excludes invalidated rows.
  isBaseline: boolean;
  isMonitoringPoint?: boolean;
  invalidatedAt: Date | string | null;
  recordedAt?: Date | string | null;
  createdAt?: Date | string | null;
};

type TimedReading = Pick<MoistureReadingRow, "id" | "moistureLevel" | "recordedAt" | "createdAt">;

function readingTimestamp(r: TimedReading): number {
  const raw = r.recordedAt ?? r.createdAt;
  if (!raw) return 0;
  const t = raw instanceof Date ? raw.getTime() : new Date(raw).getTime();
  return Number.isFinite(t) ? t : 0;
}

const tidy = (text: string) => text.trim().toLowerCase();

type SpotFields = Pick<
  MoistureReadingRow,
  "location" | "surfaceType" | "depth" | "sketchRoomId" | "unit" | "isBaseline" | "invalidatedAt"
>;

/**
 * Names a spot: the plan room it is linked to, then place, material and depth.
 * A reading with no room link belongs to the one linked room using its place
 * name. When there are two, nobody can tell which it was, so it stands on its own.
 */
function spotNames(readings: ReadonlyArray<SpotFields>) {
  const rooms = new Map<string, Set<string>>();
  for (const r of readings) {
    if (!r.sketchRoomId) continue;
    const place = tidy(r.location);
    rooms.set(place, (rooms.get(place) ?? new Set()).add(r.sketchRoomId));
  }
  return (r: SpotFields): string => {
    const place = tidy(r.location);
    const named = rooms.get(place);
    const room = r.sketchRoomId || (named?.size === 1 ? [...named][0] : "");
    // As JSON, so typed text can never run from one part of the name into the next.
    return JSON.stringify([room, place, surfaceKey(r.surfaceType), tidy(r.depth || "Surface")]);
  };
}

/**
 * Not every reading names its meter scale. Where every other reading of the same
 * physical point was on one scale, a reading that names none is taken to be on
 * it too: it is judged on that scale, and marked `unitAssumed`. A reading of
 * another pin, floor or depth says nothing about it, and where the point has
 * been read on both scales nobody can tell, so it is left as recorded.
 */
export function withPointScales<T extends MoistureReadingRow>(
  readings: ReadonlyArray<T>,
): Array<T & { unitAssumed?: true }> {
  const monitored = readings.filter((r) => isProgressReading(r) && isMoistureContentUnit(r.unit));
  const spotName = spotNames(monitored);
  const spots = new Map<string, T[]>();
  for (const r of [...monitored].sort(newestFirst)) {
    spots.set(spotName(r), [...(spots.get(spotName(r)) ?? []), r]);
  }
  const assumed = new Map<T, string>();
  for (const point of [...spots.values()].flatMap(pointsOfSpot)) {
    const scales = new Set(point.map((r) => meterScale(r.unit)).filter((scale) => scale !== null));
    if (scales.size !== 1) continue;
    const unit = scales.has("WME") ? "WME" : "PERCENT_MC";
    for (const r of point) if (!meterScale(r.unit)) assumed.set(r, unit);
  }
  return readings.map((r) => {
    const unit = assumed.get(r);
    return unit ? { ...r, unit, unitAssumed: true } : r;
  });
}

/**
 * Pins closer than this share of the plan's width and height can be one point.
 * The tiny extra keeps rounding from deciding a pin exactly 5% away.
 */
const SAME_PIN = 0.05 + 1e-9;

const pinOf = (r: MoistureReadingRow) =>
  typeof r.mapX === "number" && typeof r.mapY === "number" ? { x: r.mapX, y: r.mapY } : null;

/**
 * The points of one spot, each with its readings newest first; the spot's
 * readings are given newest first too.
 *
 * A repeat visit is pinned separately, so pins close together are the same
 * point. A reading joins the point nearest to it, and only when it is close to
 * every pin already there and clearly closer than to the next one, however far
 * off that one is. Otherwise it
 * could be either, or neither, so it stands alone: a dry reading between two
 * wet pins clears neither. An unpinned reading stands alone the same way when
 * the spot has more than one pinned point.
 */
function pointsOfSpot<T extends MoistureReadingRow>(spot: T[]): T[][] {
  const points: Array<{ pins: Array<{ x: number; y: number }>; readings: T[] }> = [];
  for (const reading of [...spot].reverse()) {
    const pin = pinOf(reading);
    if (!pin) continue;
    const [best, next] = points
      .map((point) => {
        const away = point.pins.map((p) => Math.max(Math.abs(p.x - pin.x), Math.abs(p.y - pin.y)));
        return { point, nearest: Math.min(...away), furthest: Math.max(...away) };
      })
      .sort((a, b) => a.nearest - b.nearest);
    if (best && best.furthest <= SAME_PIN && (!next || best.nearest * 2 < next.nearest)) {
      best.point.pins.push(pin);
      best.point.readings.unshift(reading);
    } else {
      points.push({ pins: [pin], readings: [reading] });
    }
  }
  if (points.length <= 1) return [spot];
  const unpinned = spot.filter((reading) => !pinOf(reading));
  return [...points.map((point) => point.readings), ...(unpinned.length > 0 ? [unpinned] : [])];
}

/**
 * Newest first. Two readings with the same time count as the wetter one, then
 * go by id, so the same readings give the same points whatever order they
 * arrive in.
 */
export const newestFirst = (a: TimedReading, b: TimedReading) =>
  readingTimestamp(b) - readingTimestamp(a) ||
  b.moistureLevel - a.moistureLevel ||
  (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * The job's monitored points, each with its readings newest first. References
 * and withdrawn readings are left out. Everything that asks "which readings are
 * the same point" asks here.
 */
export function dryingPoints<T extends MoistureReadingRow>(
  readings: T[],
): Array<Array<T & { unitAssumed?: true }>> {
  const candidates = withPointScales(readings.filter(isProgressReading)).sort(newestFirst);
  const spotName = spotNames(candidates);
  const spots = new Map<string, typeof candidates>();
  for (const reading of candidates) {
    // A reading on one meter scale never replaces one on another.
    const key = `${spotName(reading)} ${meterScale(reading.unit) ?? ""}`;
    spots.set(key, [...(spots.get(key) ?? []), reading]);
  }
  return [...spots.values()].flatMap(pointsOfSpot);
}

/** The newest reading of every point: what the drying goal is judged on. */
export function latestMonitoringReadingsForDryingGoal<T extends MoistureReadingRow>(
  readings: T[],
): Array<T & { unitAssumed?: true }> {
  return dryingPoints(readings)
    .map(([newest]) => newest)
    .sort((a, b) => readingTimestamp(a) - readingTimestamp(b));
}

/** Points marked for monitoring on any visit: one read on three days is one. */
export function countMonitoringPoints(readings: MoistureReadingRow[]): number {
  return dryingPoints(readings).filter((point) => point.some((r) => r.isMonitoringPoint)).length;
}

/**
 * A name for each reading's point, for charts and lists. Points in one place
 * that would share a name also say their material and depth, then the meter
 * scale, then a number. No two points ever get the same name.
 */
export function pointNames(readings: MoistureReadingRow[]): Map<string, string> {
  const points = dryingPoints(readings);
  const place = ([r]: MoistureReadingRow[]) => r.location.trim();
  const detail = (point: MoistureReadingRow[]) =>
    `${place(point)}, ${point[0].surfaceType}, ${point[0].depth || "Surface"}`;
  const measured = (point: MoistureReadingRow[]) => {
    const scale = point.map((r) => meterScale(r.unit)).find(Boolean);
    return scale ? `${detail(point)}, ${scale}` : detail(point);
  };
  const tally = (name: (point: MoistureReadingRow[]) => string) => {
    const counts = new Map<string, number>();
    for (const point of points) {
      const key = tidy(name(point));
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return (point: MoistureReadingRow[]) => counts.get(tidy(name(point)))! > 1;
  };
  const sharesPlace = tally(place);
  const sharesDetail = tally(detail);
  const sharesMeasured = tally(measured);
  const used = new Set<string>();
  const names = new Map<string, string>();
  for (const point of points) {
    const base = sharesDetail(point)
      ? measured(point)
      : sharesPlace(point) ? detail(point) : place(point);
    let name = sharesMeasured(point) ? `${base}, point 1` : base;
    // A place can be typed to look like another point's full name.
    for (let n = 2; used.has(tidy(name)); n++) name = `${base}, point ${n}`;
    used.add(tidy(name));
    for (const reading of point) names.set(reading.id, name);
  }
  return names;
}
