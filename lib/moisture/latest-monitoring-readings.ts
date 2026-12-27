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

/** Pins closer than this share of the plan's width or height are one point. */
const SAME_PIN = 0.05;

const pinOf = (r: MoistureReadingRow) =>
  typeof r.mapX === "number" && typeof r.mapY === "number" ? { x: r.mapX, y: r.mapY } : null;

/**
 * The newest reading at each point of one spot, given newest first. A repeat
 * visit is pinned separately, so pins close together are the same point. With
 * pins further apart, an unpinned reading could be either: it stands alone.
 */
function newestPerPin<T extends MoistureReadingRow>(spot: T[]): T[] {
  const pinned: T[] = [];
  for (const reading of spot) {
    const pin = pinOf(reading);
    const known = pinned.some((other) => {
      const at = pinOf(other)!;
      return pin && Math.abs(at.x - pin.x) <= SAME_PIN && Math.abs(at.y - pin.y) <= SAME_PIN;
    });
    if (pin && !known) pinned.push(reading);
  }
  if (pinned.length <= 1) return [spot[0]];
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
