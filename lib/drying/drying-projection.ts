/**
 * RA-9240: the drying-goal projection. Each location and material is projected
 * from its own starting reading (projectFrom) to its own drying goal; the job is dry when the
 * last of them is. It used to join the highest reading on the job to whichever
 * material had the most readings, which could be two different materials.
 */
import { pickReferenceReadings } from "@/lib/iicrc-dry-standards";
import {
  assessDryingGroups,
  type DryingReadingInput,
} from "@/lib/moisture/latest-monitoring-readings";
import { computeTargetCurve, type TargetCurveResult } from "@/lib/drying/target-curve";

export interface DryingProjection {
  targetCurve: TargetCurveResult | null;
  projectedCompletion: {
    /** Days after the reading this material is projected from. */
    day: number;
    standardsRef: string;
    location: string;
    surfaceType: string;
  } | null;
  /**
   * "not_enough_evidence": a material could not be assessed, or the history was
   * cut short, so a date would be a guess. "no_data": no moisture reading yet.
   */
  projectionStatus: "projected" | "at_goal" | "not_enough_evidence" | "no_data";
}

export const NO_PROJECTION: DryingProjection = {
  targetCurve: null,
  projectedCompletion: null,
  projectionStatus: "no_data",
};

type DatedReading = DryingReadingInput & {
  unit: string | null;
  recordedAt: Date | string;
};

const MS_PER_DAY = 86_400_000;

export function projectDrying(
  history: { readings: DatedReading[]; cutShort: boolean },
  input: {
    storedTargets?: Record<string, number> | null;
    category: string;
    waterClass: string;
    roomVolumeM3: number;
    dehumidifierCapacityLpd: number;
  },
): DryingProjection {
  if (history.cutShort) return { ...NO_PROJECTION, projectionStatus: "not_enough_evidence" };

  const groups = assessDryingGroups(
    history.readings,
    pickReferenceReadings(history.readings),
    input.storedTargets,
  );
  if (groups.every((g) => !g.standing)) return NO_PROJECTION;
  if (groups.some((g) => g.status === "not-assessed")) {
    return { ...NO_PROJECTION, projectionStatus: "not_enough_evidence" };
  }

  let last: { curve: TargetCurveResult; at: number; location: string; surfaceType: string } | null =
    null;
  for (const { status, projectFrom, goal, location, surfaceType } of groups) {
    if (status === "dry" || !projectFrom || !goal) continue;
    const curve = computeTargetCurve({
      initialMC: projectFrom.moistureLevel,
      materialType: surfaceType,
      category: input.category,
      waterClass: input.waterClass,
      roomVolumeM3: input.roomVolumeM3,
      dehumidifierCapacityLpd: input.dehumidifierCapacityLpd,
      goalMC: goal.target,
    });
    const at =
      new Date(projectFrom.recordedAt).getTime() + curve.projectedCompletionDay * MS_PER_DAY;
    if (!last || at > last.at) last = { curve, at, location, surfaceType };
  }
  if (!last) return { ...NO_PROJECTION, projectionStatus: "at_goal" };
  return {
    targetCurve: last.curve,
    projectedCompletion: {
      day: last.curve.projectedCompletionDay,
      standardsRef: last.curve.standardsRef,
      location: last.location,
      surfaceType: last.surfaceType,
    },
    projectionStatus: "projected",
  };
}
