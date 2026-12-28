import { meterScale, moistureText, type MeterScale } from "@/lib/moisture/units";

export interface ScaleAverage {
  /** Null when the readings don't say which scale they are on. */
  scale: MeterScale | null;
  average: number;
}

/**
 * The average of each meter scale's readings, wettest first. The same wall
 * reads differently on each scale, so they are never averaged together: a low
 * figure on one would hide a high one on the other.
 */
export function averagesByScale(
  readings: ReadonlyArray<{ moistureLevel: number; unit?: string | null }>,
): ScaleAverage[] {
  const levels = new Map<MeterScale | null, number[]>();
  for (const { moistureLevel, unit } of readings) {
    const scale = meterScale(unit);
    levels.set(scale, [...(levels.get(scale) ?? []), moistureLevel]);
  }
  return [...levels]
    .map(([scale, list]) => ({
      scale,
      average: list.reduce((sum, level) => sum + level, 0) / list.length,
    }))
    .sort((a, b) => b.average - a.average);
}

/** "25.0% WME and 8.0% MC", each scale named when it was recorded. */
export function averagesText(averages: ReadonlyArray<ScaleAverage>): string {
  if (averages.length === 0) return "0.0%";
  return averages
    .map(({ scale, average }) => moistureText(average.toFixed(1), scale))
    .join(" and ");
}
