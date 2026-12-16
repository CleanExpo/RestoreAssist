/**
 * Is the job dry NOW? Re-evaluates the latest valid monitoring reading per
 * point against the drying goal (reference reading first, then the stored
 * material targets), exactly as the drying-goal evaluation does.
 *
 * Used before a retrospective sign-off and by Close Job: a goal certified
 * earlier does not stay true if newer readings show the building wet again.
 */
import {
  evaluateDryingGoal,
  pickReferenceReadings,
  type DryingGoalGap,
} from "@/lib/iicrc-dry-standards";
import {
  latestMonitoringReadingsForDryingGoal,
  type MoistureReadingRow,
} from "@/lib/moisture/latest-monitoring-readings";

export const DRYNESS_READING_SELECT = {
  id: true,
  location: true,
  surfaceType: true,
  moistureLevel: true,
  isBaseline: true,
  isMonitoringPoint: true,
  unit: true,
  invalidatedAt: true,
  recordedAt: true,
  createdAt: true,
} as const;

export interface CurrentDryness {
  /** True only when there is at least one current reading and none fail. */
  dry: boolean;
  readingsChecked: number;
  failing: DryingGoalGap[];
}

export function currentDryness(
  readings: Array<MoistureReadingRow & { unit: string | null }>,
  materialTargets: unknown,
): CurrentDryness {
  const valid = readings.filter((r) => !r.invalidatedAt);
  const latest = latestMonitoringReadingsForDryingGoal(valid);
  const targets =
    materialTargets && typeof materialTargets === "object"
      ? (materialTargets as Record<string, number>)
      : {};
  const { failing } = evaluateDryingGoal(latest, targets, pickReferenceReadings(valid));
  return { dry: latest.length > 0 && failing.length === 0, readingsChecked: latest.length, failing };
}
