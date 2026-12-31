/**
 * P2 / V1 P1-2 (D-003): which readings a drying verdict is judged on.
 * Baseline (unaffected-area) readings are excluded.
 *
 * RA-9240: a reading does not record which spot it was taken at, so two spots
 * in one room can share a location and a material. This module never guesses
 * that two readings are the same spot. Instead:
 *
 * - Within a visit, the wettest reading stands.
 * - A later visit replaces an earlier one only when it took at least as many
 *   readings of that location and material. With fewer, the records cannot show
 *   that every spot was read again, so the earlier visit still counts.
 *
 * - Only a reading in a moisture unit, or with no unit, can be judged. One in a
 *   unit nobody recognises is never dry and never wet: it holds the material at
 *   "not assessed" until a later visit replaces it.
 *
 * Known limit: the count is all the records hold. A later visit that took as
 * many readings, but at other spots, replaces the earlier one.
 */

import {
  isAssessableReading,
  isProgressReading,
  materialKey,
  readingGoalStatus,
  storedTargetsByMaterial,
  type DryingGoal,
  type ReadingStatus,
} from "@/lib/iicrc-dry-standards";
import { isHumidityOrTemperatureUnit } from "@/lib/moisture/units";

export type DryingReadingInput = {
  location: string;
  surfaceType: string;
  moistureLevel: number;
  unit?: string | null;
  // Required keys (RA-8508 review): readers select both, or pass null when
  // their query already excludes invalidated rows.
  isBaseline: boolean;
  invalidatedAt: Date | string | null;
  recordedAt?: Date | string | null;
  createdAt?: Date | string | null;
};

export type MoistureReadingRow = DryingReadingInput & {
  id: string;
  isMonitoringPoint?: boolean;
};

/**
 * Readings less than this far apart belong to one visit. A gap, not a calendar
 * day, so a visit that runs past midnight stays whole in every time zone.
 */
const VISIT_GAP_MS = 8 * 60 * 60 * 1000;

function readingTimestamp(r: DryingReadingInput): number | null {
  const raw = r.recordedAt ?? r.createdAt;
  if (!raw) return null;
  const t = raw instanceof Date ? raw.getTime() : new Date(raw).getTime();
  return Number.isFinite(t) ? t : null;
}

function isUsable(r: DryingReadingInput): boolean {
  return isAssessableReading({ moistureLevel: r.moistureLevel, unit: r.unit ?? null });
}

/** Room names match ignoring case and surrounding spaces. */
export function locationKey(location: string): string {
  return location.trim().toLowerCase();
}

function wettest<T extends DryingReadingInput>(readings: T[]): T | null {
  return readings.reduce<T | null>(
    (a, b) => (a === null || b.moistureLevel > a.moistureLevel ? b : a),
    null,
  );
}

export interface DryingGroup<T> {
  location: string;
  surfaceType: string;
  /** The moisture reading the verdict is judged on. Null when there is none. */
  standing: T | null;
  /** The wettest moisture reading of the first visit: where drying started. */
  start: T | null;
  /**
   * Where a dry date is worked out from: the start, or the standing reading once
   * the material has got wetter than it started. A date worked out from a drier
   * start would already have passed while the material is wet.
   */
  projectFrom: T | null;
  /**
   * A reading nobody can judge that no later visit has replaced: one in a unit
   * that is not recognised, or humidity or temperature where the material has no
   * moisture reading at all. While there is one, the material is never dry.
   */
  unassessed: T | null;
}

/** Applies the rule above to the readings of one location and material. */
function assessGroup<T extends DryingReadingInput>(
  readings: T[],
): Pick<DryingGroup<T>, "standing" | "start" | "projectFrom" | "unassessed"> {
  const dated: Array<{ reading: T; at: number }> = [];
  // An undated reading cannot be shown to be out of date, so it always counts.
  const counted: T[] = [];
  for (const reading of readings) {
    const at = readingTimestamp(reading);
    if (at === null) counted.push(reading);
    else dated.push({ reading, at });
  }
  dated.sort((a, b) => a.at - b.at);

  const visits: T[][] = [];
  let previous = -Infinity;
  for (const { reading, at } of dated) {
    if (at - previous >= VISIT_GAP_MS) visits.push([]);
    visits[visits.length - 1].push(reading);
    previous = at;
  }

  // Only moisture readings can show that a spot was read again.
  let mostTaken = 0;
  for (const visit of [...visits].reverse()) {
    if (visit.length <= mostTaken) continue;
    counted.push(...visit);
    mostTaken = Math.max(mostTaken, visit.filter(isUsable).length);
  }

  const standing = wettest(counted.filter(isUsable));
  const firstVisit = visits.find((visit) => visit.some(isUsable));
  const start = firstVisit ? wettest(firstVisit.filter(isUsable)) : standing;
  return {
    standing,
    start,
    projectFrom:
      standing && start && standing.moistureLevel > start.moistureLevel ? standing : start,
    unassessed: counted.find((r) => !isUsable(r)) ?? null,
  };
}

/** One entry per location and material that has a progress reading. */
export function dryingGroups<T extends DryingReadingInput>(
  readings: readonly T[],
): DryingGroup<T>[] {
  const byKey = new Map<string, T[]>();
  for (const reading of readings) {
    if (!isProgressReading(reading)) continue;
    const key = JSON.stringify([
      locationKey(reading.location),
      reading.surfaceType.trim().toLowerCase(),
    ]);
    const group = byKey.get(key);
    if (group) group.push(reading);
    else byKey.set(key, [reading]);
  }

  return [...byKey.values()].map((group) => {
    // Humidity and temperature say nothing about how wet the material is, so
    // they never stand in for, or clear, a moisture reading. A group with no
    // moisture reading keeps them, so the caller can see it was never measured.
    const material = group.filter((r) => !isHumidityOrTemperatureUnit(r.unit));
    return {
      location: group[0].location,
      surfaceType: group[0].surfaceType,
      ...assessGroup(material.length > 0 ? material : group),
    };
  });
}

export interface AssessedGroup<T> extends DryingGroup<T> {
  /** The material's own drying goal. Null when it has no moisture reading. */
  goal: DryingGoal | null;
  status: ReadingStatus;
}

/**
 * The one verdict per location and material: every screen, email and report in
 * RA-9240 takes its status from here. Dry needs a standing moisture reading at
 * its goal and nothing left that could not be judged.
 */
export function assessDryingGroups<T extends DryingReadingInput>(
  readings: readonly T[],
  references: Record<string, number>,
  storedTargets?: Record<string, number> | null,
): AssessedGroup<T>[] {
  const stored = storedTargetsByMaterial(storedTargets);
  return dryingGroups(readings).map((group) => {
    if (!group.standing) return { ...group, goal: null, status: "not-assessed" };
    const { goal, status } = readingGoalStatus(
      { ...group.standing, unit: group.standing.unit ?? null },
      references,
      stored[materialKey(group.surfaceType)],
    );
    return {
      ...group,
      goal,
      status: status === "dry" && group.unassessed ? "not-assessed" : status,
    };
  });
}

/**
 * Readings that take part in drying-goal evaluation: the one that stands for
 * each location and material, and any that nobody could judge, oldest first.
 */
export function latestMonitoringReadingsForDryingGoal<T extends MoistureReadingRow>(
  readings: T[],
): T[] {
  return dryingGroups(readings)
    .flatMap((group) => [group.standing, group.unassessed])
    .filter((r): r is T => r !== null)
    .sort((a, b) => (readingTimestamp(a) ?? 0) - (readingTimestamp(b) ?? 0));
}
