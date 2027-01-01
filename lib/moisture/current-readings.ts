import {
  judgeDrying,
  type DryingReading,
  type JudgedPoint,
} from "@/lib/drying-goal/evidence";
import { meterScale } from "@/lib/moisture/units";

/**
 * The newest reading of every point on the job, judged by the same rules as the
 * drying sign-off. References, withdrawn readings, humidity and temperature are
 * left out: none of them says how wet the job's own material is.
 *
 * `sharedRoomNames` comes from loadSharedRoomNames(): two rooms called "Hall"
 * are two places, so a dry reading in one never replaces a wet one in the other.
 */
export function currentReadings(
  rows: DryingReading[],
  sharedRoomNames: string[],
  materialTargets?: unknown,
): JudgedPoint[] {
  return judgeDrying({ rows, sharedRoomNames }, materialTargets).points;
}

export interface MaterialLevel {
  surfaceType: string;
  moistureLevel: number;
  /** At the job's own goal for it, so it isn't wet whatever the number says. */
  atGoal: boolean;
  /** The number can't be trusted against a percentage limit until it is compared with a reference. */
  unconfirmed: boolean;
}

/**
 * The wettest of each material: a wet carpet never hides the wet wall beside it,
 * and a point at its goal never hides one of the same material that is not.
 */
export function wettestPerSurface(
  points: ReadonlyArray<JudgedPoint>,
): MaterialLevel[] {
  const bySurface = new Map<string, MaterialLevel>();
  for (const { row, status, why } of points) {
    const atGoal = status === "at-goal";
    // The limits are % MC, so a % MC figure can be held to them with no reference.
    const unconfirmed =
      why !== null && why !== "not-in-guide" && meterScale(row.unit) !== "% MC";
    const key = JSON.stringify([row.surfaceType.trim().toLowerCase(), atGoal, unconfirmed]);
    const wettest = bySurface.get(key);
    if (!wettest || row.moistureLevel > wettest.moistureLevel) {
      bySurface.set(key, {
        surfaceType: row.surfaceType,
        moistureLevel: row.moistureLevel,
        atGoal,
        unconfirmed,
      });
    }
  }
  return [...bySurface.values()];
}
