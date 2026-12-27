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
 * Names a point: the plan room it is linked to, then place, material and depth.
 * A reading with no room link belongs to the one linked room using its place
 * name. When two rooms share that name nobody can tell which it was, so it
 * stands on its own and never replaces a reading from either.
 */
function pointKeys(readings: ReadonlyArray<MoistureReadingRow>) {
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

/**
 * Readings that participate in drying-goal evaluation:
 * - excludes baselines (reference only)
 * - one row per point (see pointKeys): the newest by recordedAt/createdAt
 */
export function latestMonitoringReadingsForDryingGoal<T extends MoistureReadingRow>(
  readings: T[],
): T[] {
  const candidates = readings.filter(isProgressReading);
  const pointKey = pointKeys(candidates);
  const byKey = new Map<string, T>();

  for (const reading of candidates) {
    const key = pointKey(reading);
    const existing = byKey.get(key);
    if (!existing || readingTimestamp(reading) >= readingTimestamp(existing)) {
      byKey.set(key, reading);
    }
  }

  return [...byKey.values()].sort(
    (a, b) => readingTimestamp(a) - readingTimestamp(b),
  );
}
