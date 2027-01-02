import {
  judgeDrying,
  materialOf,
  sameName,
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
  /**
   * The number can't be trusted against a percentage limit until it is compared with
   * a reference, or a later, drier reading may have been of the same place.
   */
  unconfirmed: boolean;
}

/**
 * A later, drier reading with the same typed place. It stays a separate point only
 * because rooms on the plan share a name, so nobody can say whether it replaced this one.
 */
const mayBeReplaced = ({ row }: JudgedPoint, points: ReadonlyArray<JudgedPoint>) =>
  !row.sketchRoomId &&
  points.some(
    ({ row: later }) =>
      !later.sketchRoomId &&
      later.moistureLevel < row.moistureLevel &&
      later.recordedAt.getTime() > row.recordedAt.getTime() &&
      sameName(later.location, row.location) &&
      materialOf(later) === materialOf(row) &&
      sameName(later.depth, row.depth) &&
      meterScale(later.unit) === meterScale(row.unit) &&
      later.mapX === row.mapX &&
      later.mapY === row.mapY &&
      // Readings sorted into different areas are of different places.
      (!later.affectedArea || !row.affectedArea || sameName(later.affectedArea, row.affectedArea)),
  );

/**
 * The wettest of each material: a wet carpet never hides the wet wall beside it,
 * and a point at its goal never hides one of the same material that is not.
 */
export function wettestPerSurface(
  points: ReadonlyArray<JudgedPoint>,
): MaterialLevel[] {
  const bySurface = new Map<string, MaterialLevel>();
  for (const point of points) {
    const { row, status, why } = point;
    const atGoal = status === "at-goal";
    // The limits are % MC, so a % MC figure can be held to them with no reference.
    const unconfirmed =
      (why !== null && why !== "not-in-guide" && meterScale(row.unit) !== "% MC") ||
      mayBeReplaced(point, points);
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
