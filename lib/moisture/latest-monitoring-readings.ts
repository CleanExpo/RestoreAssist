/**
 * P2 / V1 P1-2 (D-003) — evaluate drying against the **latest** reading per
 * monitoring point, not every row in history. Baseline (unaffected-area)
 * readings are excluded from the drying-goal pass/fail set.
 */

import { isProgressReading } from "@/lib/iicrc-dry-standards";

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
  unit?: string | null;
  // Required keys (RA-8508 review): readers select both, or pass null when
  // their query already excludes invalidated rows.
  isBaseline: boolean;
  isMonitoringPoint?: boolean;
  invalidatedAt: Date | string | null;
  recordedAt?: Date | string | null;
  createdAt?: Date | string | null;
};

function readingTimestamp(r: MoistureReadingRow): number {
  const raw = r.recordedAt ?? r.createdAt;
  if (!raw) return 0;
  const t = raw instanceof Date ? raw.getTime() : new Date(raw).getTime();
  return Number.isFinite(t) ? t : 0;
}

const tidy = (text: string) => text.trim().toLowerCase();

/**
 * Names a spot: the plan room it is linked to, then place, material and depth.
 * A reading with no room link belongs to the one linked room using its place
 * name. When two rooms share that name nobody can tell which it was, so it
 * stands on its own and never replaces a reading from either.
 */
function spotKeys(readings: ReadonlyArray<MoistureReadingRow>) {
  const rooms = new Map<string, Set<string>>();
  for (const r of readings) {
    if (!r.sketchRoomId) continue;
    const place = tidy(r.location);
    rooms.set(place, (rooms.get(place) ?? new Set()).add(r.sketchRoomId));
  }
  return (r: MoistureReadingRow): string => {
    const place = tidy(r.location);
    const named = rooms.get(place);
    const room = r.sketchRoomId || (named?.size === 1 ? [...named][0] : "");
    return [room, place, tidy(r.surfaceType), tidy(r.depth || "Surface")].join("|");
  };
}

/** Pins closer than this share of the plan's width and height can be one point. */
const SAME_PIN = 0.05;

const pinOf = (r: MoistureReadingRow) =>
  typeof r.mapX === "number" && typeof r.mapY === "number" ? { x: r.mapX, y: r.mapY } : null;

/**
 * The newest reading at each point of one spot, given newest first.
 *
 * A repeat visit is pinned separately, so pins close together are the same
 * point. One reading replaces one point at most: it must be close to every pin
 * already on that point, and clearly closer to it than to any other. When it
 * could be either of two points it stands alone, so a dry reading between two
 * wet pins clears neither. An unpinned reading stands alone the same way when
 * the spot has more than one pinned point.
 */
function newestPerPin<T extends MoistureReadingRow>(spot: T[]): T[] {
  const points: Array<{ pins: Array<{ x: number; y: number }>; newest: T }> = [];
  for (const reading of [...spot].reverse()) {
    const pin = pinOf(reading);
    if (!pin) continue;
    const near = points
      .map((point) => {
        const away = point.pins.map((p) => Math.max(Math.abs(p.x - pin.x), Math.abs(p.y - pin.y)));
        return { point, nearest: Math.min(...away), furthest: Math.max(...away) };
      })
      .filter(({ furthest }) => furthest <= SAME_PIN)
      .sort((a, b) => a.nearest - b.nearest);
    const [best, next] = near;
    if (best && (!next || best.nearest * 2 < next.nearest)) {
      best.point.pins.push(pin);
      best.point.newest = reading;
    } else {
      points.push({ pins: [pin], newest: reading });
    }
  }
  if (points.length <= 1) return [spot[0]];
  const pinned = points.map((point) => point.newest);
  const unpinned = spot.find((reading) => !pinOf(reading));
  return unpinned ? [...pinned, unpinned] : pinned;
}

/** Newest first. Two readings with the same time count as the wetter one. */
const newestFirst = (a: MoistureReadingRow, b: MoistureReadingRow) =>
  readingTimestamp(b) - readingTimestamp(a) || b.moistureLevel - a.moistureLevel;

/**
 * Readings that participate in drying-goal evaluation:
 * - excludes baselines (reference only)
 * - one row per point (see spotKeys and newestPerPin): the newest by recordedAt/createdAt
 */
export function latestMonitoringReadingsForDryingGoal<T extends MoistureReadingRow>(
  readings: T[],
): T[] {
  const candidates = readings.filter(isProgressReading).sort(newestFirst);
  const spotKey = spotKeys(candidates);
  const spots = new Map<string, T[]>();
  for (const reading of candidates) {
    const key = spotKey(reading);
    spots.set(key, [...(spots.get(key) ?? []), reading]);
  }
  return [...spots.values()].flatMap(newestPerPin).sort(
    (a, b) => readingTimestamp(a) - readingTimestamp(b),
  );
}

/** Points marked for monitoring, not visits: one read on three days is one. */
export function countMonitoringPoints(readings: MoistureReadingRow[]): number {
  return latestMonitoringReadingsForDryingGoal(readings.filter((r) => r.isMonitoringPoint)).length;
}
