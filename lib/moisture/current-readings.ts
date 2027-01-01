import {
  judgeDrying,
  type DryingReading,
  type JudgedPoint,
} from "@/lib/drying-goal/evidence";

/**
 * The newest reading of every point on the job, judged by the same rules as the
 * drying sign-off. References, withdrawn readings, humidity and temperature are
 * left out: none of them says how wet the job's own material is.
 */
export function currentReadings(
  rows: DryingReading[],
  materialTargets?: unknown,
): JudgedPoint[] {
  return judgeDrying({ rows, sharedRoomNames: [] }, materialTargets).points;
}

/** The wettest of each material: a wet carpet never hides the wet wall beside it. */
export function wettestPerSurface(
  points: ReadonlyArray<JudgedPoint>,
): Array<{ surfaceType: string; moistureLevel: number }> {
  const bySurface = new Map<string, { surfaceType: string; moistureLevel: number }>();
  for (const { row } of points) {
    const key = row.surfaceType.trim().toLowerCase();
    const wettest = bySurface.get(key);
    if (!wettest || row.moistureLevel > wettest.moistureLevel) {
      bySurface.set(key, { surfaceType: row.surfaceType, moistureLevel: row.moistureLevel });
    }
  }
  return [...bySurface.values()];
}
