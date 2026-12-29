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

/**
 * Names a spot: the plan room it is linked to, then place, material and depth.
 * A reading with no room link never joins a linked one: the building can hold a
 * second Hall that isn't on the plan, and a dry reading there must not clear
 * this one.
 */
const spotName = (r: MoistureReadingRow): string =>
  // As JSON, so typed text can never run from one part of the name into the next.
  JSON.stringify([
    r.sketchRoomId || "",
    tidy(r.location),
    surfaceKey(r.surfaceType),
    tidy(r.depth || "Surface"),
  ]);

/**
 * The physical points read, each with its readings newest first. The meter
 * scale is not looked at here: which pin a visit belongs to has to be settled
 * from every reading of the spot, or splitting by scale would hide that a visit
 * could have been to either of two pins.
 */
function physicalPoints<T extends MoistureReadingRow>(readings: ReadonlyArray<T>): Array<Array<T & PointMarks>> {
  const spots = new Map<string, T[]>();
  for (const r of [...readings].sort(newestFirst)) {
    const name = spotName(r);
    spots.set(name, [...(spots.get(name) ?? []), r]);
  }
  return [...spots.values()].flatMap(pointsOfSpot);
}

/** How many meter scales the job's valid readings name, references included. */
export const scalesUsed = (readings: ReadonlyArray<MoistureReadingRow>): number =>
  new Set(readings.filter((r) => !r.invalidatedAt).map((r) => meterScale(r.unit)).filter(Boolean)).size;

/**
 * Not every reading names its meter scale. Where every other reading of the same
 * physical point was on one scale, a reading that names none is taken to be on
 * it too: it is judged on that scale, and marked `unitAssumed`. A reading of
 * another pin, floor or depth says nothing about it. Once both scales have been
 * used anywhere on the job, references included, the meter may have been changed
 * before any visit, so nobody can tell and it is left as recorded.
 *
 * Give it every reading of the job: a scale used only for a reference counts.
 */
export function withPointScales<T extends MoistureReadingRow>(
  readings: ReadonlyArray<T>,
): Array<T & { unitAssumed?: true }> {
  const monitored = readings.filter((r) => isProgressReading(r) && isMoistureContentUnit(r.unit));
  const assumed = new Map<T, string>();
  if (scalesUsed(readings) !== 1) return [...readings];
  for (const point of physicalPoints(monitored)) {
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

type Pin = { x: number; y: number };

/** A point's pins and readings, both newest first: pin `i` is reading `i`'s. */
type PinnedPoint<T> = { pins: Pin[]; readings: T[] };

/** What working out the points adds to a reading. */
export type PointMarks = {
  /** The meter scale was worked out from the point's other readings. */
  unitAssumed?: true;
  /** It could be a visit to any of several pinned points here, so it proves none dry. */
  unplaced?: true;
};

/**
 * The points of one spot, each with its readings newest first; the spot's
 * readings are given newest first too.
 *
 * A repeat visit is pinned separately, so pins close together are the same
 * point. A reading joins the point nearest to it, and only when it is close to
 * every pin already there and clearly closer than to the next one, however far
 * off that one is. Otherwise it
 * could be either, or neither, so it stands alone: a dry reading between two
 * wet pins clears neither. When the spot has more than one pinned point, every
 * unpinned reading stands alone the same way: two of them can be visits to
 * different points, so a dry one never clears a wet one. Nobody can say what
 * such a visit read, so it is marked `unplaced` until someone pins it.
 */
function pointsOfSpot<T extends MoistureReadingRow>(spot: T[]): Array<Array<T & PointMarks>> {
  const points: PinnedPoint<T>[] = [];
  for (const reading of [...spot].reverse()) {
    const pin = pinOf(reading);
    if (!pin) continue;
    const [best, next] = points
      .map((point) => {
        const away = point.pins.map((p) => apart(p, pin));
        return { point, nearest: Math.min(...away), furthest: Math.max(...away) };
      })
      .sort((a, b) => a.nearest - b.nearest);
    if (best && best.furthest <= SAME_PIN && (!next || best.nearest * 2 < next.nearest)) {
      best.point.pins.unshift(pin);
      best.point.readings.unshift(reading);
    } else {
      points.push({ pins: [pin], readings: [reading] });
    }
  }
  settle(points);
  if (points.length <= 1) return [spot];
  const unpinned = spot.filter((reading) => !pinOf(reading));
  return [
    ...points.map((point) => point.readings),
    ...unpinned.map((reading) => [{ ...reading, unplaced: true as const }]),
  ];
}

const apart = (a: Pin, b: Pin) => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));

/**
 * Checks every visit again once all the pins are known. A visit can look like a
 * repeat of the only pin so far, until a later one shows a second point just as
 * near: then nobody can say which it was, so it stands alone and clears neither.
 */
function settle<T>(points: PinnedPoint<T>[]): void {
  for (let moved = true; moved; ) {
    moved = false;
    for (const point of [...points]) {
      if (point.pins.length < 2) continue;
      const unsure = point.pins.findIndex((pin, i) => {
        const own = Math.min(...point.pins.filter((_, j) => j !== i).map((p) => apart(p, pin)));
        return points.some(
          (other) => other !== point && other.pins.some((p) => own * 2 >= apart(p, pin)),
        );
      });
      if (unsure < 0) continue;
      points.push({
        pins: point.pins.splice(unsure, 1),
        readings: point.readings.splice(unsure, 1),
      });
      moved = true;
    }
  }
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
 * and withdrawn readings are left out, but give it every reading of the job: the
 * references help say which meter scale was used. Everything that asks "which readings are
 * the same point" asks here.
 */
export function dryingPoints<T extends MoistureReadingRow>(
  readings: T[],
): Array<Array<T & PointMarks>> {
  const mixed = scalesUsed(readings) > 1;
  return physicalPoints(withPointScales(readings).filter(isProgressReading)).flatMap((point) => {
    // A reading on one meter scale never replaces one on another. With both
    // scales in use, two readings that name neither may be on different ones, so
    // each stands alone: a dry one never clears a wet one.
    const byScale = new Map<string, typeof point>();
    for (const reading of point) {
      const scale = meterScale(reading.unit) ?? (mixed ? reading.id : "");
      byScale.set(scale, [...(byScale.get(scale) ?? []), reading]);
    }
    return [...byScale.values()];
  });
}

/** The newest reading of every point: what the drying goal is judged on. */
export function latestMonitoringReadingsForDryingGoal<T extends MoistureReadingRow>(
  readings: T[],
): Array<T & PointMarks> {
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
  // Numbered by when each was first read, so a later visit never renumbers them.
  // Readings saved together share a time, so the first reading's id settles it.
  const oldestFirst = (a: MoistureReadingRow, b: MoistureReadingRow) =>
    readingTimestamp(a) - readingTimestamp(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const points = dryingPoints(readings)
    .map((point) => ({ point, first: [...point].sort(oldestFirst)[0] }))
    .sort((a, b) => oldestFirst(a.first, b.first))
    .map(({ point }) => point);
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
