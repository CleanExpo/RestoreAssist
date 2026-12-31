/**
 * RA-9240: the drying charts' one source for which readings are plotted and
 * which reading each location and material is judged on. It is the shared
 * standing-reading rule, so a chart cannot call dry what the report does not.
 */
import { isAssessableReading, type ChartReadingGoal } from "@/lib/iicrc-dry-standards";
import { dryingGroups } from "@/lib/moisture/latest-monitoring-readings";

/** The charts are given progress readings only; the API leaves out the rest. */
export interface ChartReading {
  location: string;
  surfaceType: string;
  moistureLevel: number;
  recordedAt: string;
  unit?: string | null;
  /** The report's target for this reading; a chart is never looser than it. */
  target?: number | null;
}

export interface ChartGroup<T> {
  location: string;
  surfaceType: string;
  /** The reading shown for this material: the one the verdict rests on. */
  reading: T;
  /** The wettest moisture reading of the first visit. */
  start: T | null;
  goal: ChartReadingGoal;
}

/** Only moisture readings are plotted: humidity is not a point on this axis. */
export function plottableReadings<T extends ChartReading>(readings: readonly T[]): T[] {
  return readings.filter((r) =>
    isAssessableReading({ moistureLevel: r.moistureLevel, unit: r.unit }),
  );
}

export function chartGroups<T extends ChartReading>(
  readings: readonly T[],
  goalFor: (reading: T) => ChartReadingGoal,
): ChartGroup<T>[] {
  return dryingGroups(
    readings.map((r) => ({ ...r, source: r, isBaseline: false, invalidatedAt: null })),
  ).flatMap(({ location, surfaceType, standing, start, unassessed }) => {
    let shown = standing ?? unassessed;
    if (!shown) return [];
    let goal = goalFor(shown.source);
    // Dry beside a reading nobody can judge is not dry: show that reading.
    if (goal.status === "dry" && unassessed) {
      shown = unassessed;
      goal = goalFor(unassessed.source);
    }
    return [
      { location, surfaceType, reading: shown.source, start: start?.source ?? null, goal },
    ];
  });
}
