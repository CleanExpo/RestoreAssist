/**
 * Per-area drying timeline — client-safe curated states (client portal Phase 5 / RA-6950).
 *
 * Judges every monitored point of an area as the sign-off does
 * (lib/moisture/judged-readings.ts), forecasts the ones still drying
 * (lib/drying/forecast.ts), then collapses both into a curated on-track /
 * needs-attention state with a plain-English "estimate" label.
 *
 * Moisture-content readings are legal exhibits (drying logs) — this module
 * NEVER returns a raw reading or MC% value, only the derived state and a
 * calendar-date estimate.
 */

import { forecastPoint } from "@/lib/drying/forecast";
import { DEFAULT_TIME_ZONE } from "@/lib/calendar/zoned-time";
import { judgeReadings } from "@/lib/moisture/judged-readings";
import type { MoistureReadingRow } from "@/lib/moisture/latest-monitoring-readings";
import { areaOfReading, areasHintedAt } from "@/lib/moisture/reading-room-join";

const DEFAULT_CATEGORY = "Category 2";
const DEFAULT_CLASS = "Class 2";
// Reference conditions used by the target-curve model
// (see lib/drying/target-curve.ts REF_ROOM_M3 / REF_DEHU_LPD) — the portal
// has no per-area room-volume/dehumidifier-capacity fields to draw on, so it
// projects against the same reference conditions the drying-goal route falls
// back to when a technician hasn't supplied them.
const DEFAULT_ROOM_VOLUME_M3 = 25;
const DEFAULT_DEHU_CAPACITY_LPD = 50;

// Gap (MC percentage points) an area may sit above the expected target curve
// before it's flagged "needs-attention" — absorbs normal reading-to-reading
// noise without alarming the client over routine variance.
const ON_TRACK_GAP_TOLERANCE = 5;


const ESTIMATE_DATE_FORMAT: Intl.DateTimeFormatOptions = {
  day: "2-digit",
  month: "long",
  year: "numeric",
};

export type AreaDryingStatus = "on-track" | "needs-attention";

export interface AreaDryingState {
  areaId: string;
  areaLabel: string;
  status: AreaDryingStatus;
  estimateLabel: string;
}

// Curated "drying complete" marker — the only signal the digest (RA-6951)
// uses to derive "X of Y areas at drying goal". Kept as the exact string
// buildDryingTimeline already emits below, so no new field is added to the
// legally-guarded AreaDryingState shape (see the "never exposes raw..." test).
export const DRY_COMPLETE_ESTIMATE_LABEL =
  "Estimate: drying complete for this area.";

export function isAreaAtDryingGoal(
  state: Pick<AreaDryingState, "estimateLabel">,
): boolean {
  return state.estimateLabel === DRY_COMPLETE_ESTIMATE_LABEL;
}

export type DryingTimelineReadingInput = MoistureReadingRow & {
  sketchRoom?: { name: string } | null;
};

export interface DryingTimelineAreaInput {
  id: string;
  roomZoneId: string;
}

export interface BuildDryingTimelineInput {
  areas: DryingTimelineAreaInput[];
  /**
   * Every valid reading of the job. A list cut short could be missing a wet
   * point or the reference a goal comes from, so it must never be passed here.
   */
  readings: DryingTimelineReadingInput[];
  /** From DryingGoalRecord.targetCategory — defaults to "Category 2" when not yet set. */
  targetCategory?: string | null;
  /** From DryingGoalRecord.targetClass — defaults to "Class 2" when not yet set. */
  targetClass?: string | null;
  /** From DryingGoalRecord.materialTargets: the goals stored for the job. */
  materialTargets?: unknown;
  /** The business's time zone, for the date the client reads. */
  timeZone?: string;
  /** Injectable for deterministic tests; defaults to the current time. */
  now?: Date;
}

/**
 * Build the curated per-area drying timeline for the client portal.
 *
 * Areas with no moisture readings yet are omitted (nothing to project).
 */
export function buildDryingTimeline(
  input: BuildDryingTimelineInput,
): AreaDryingState[] {
  const now = input.now ?? new Date();
  const conditions = {
    category: input.targetCategory ?? DEFAULT_CATEGORY,
    waterClass: input.targetClass ?? DEFAULT_CLASS,
    roomVolumeM3: DEFAULT_ROOM_VOLUME_M3,
    dehumidifierCapacityLpd: DEFAULT_DEHU_CAPACITY_LPD,
  };
  const { points } = judgeReadings(input.readings, input.materialTargets);

  // Each point counts in one area. One that could be in several, or whose place
  // only hints at an area ("Kitchen — floor"), finishes none of them: nobody
  // can tell which area it speaks for.
  const pointsOf = new Map<string, typeof points>();
  const unplacedIn = new Map<string, typeof points>();
  for (const point of points) {
    const found = areaOfReading(point[0].row, input.areas);
    if (found && "area" in found) {
      pointsOf.set(found.area.id, [...(pointsOf.get(found.area.id) ?? []), point]);
      continue;
    }
    const couldBe = found?.couldBe ?? areasHintedAt(point[0].row, input.areas);
    for (const area of couldBe) {
      unplacedIn.set(area.id, [...(unplacedIn.get(area.id) ?? []), point]);
    }
  }

  const states: AreaDryingState[] = [];
  for (const area of input.areas) {
    const areaPoints = pointsOf.get(area.id) ?? [];
    const unplaced = unplacedIn.get(area.id) ?? [];
    if (areaPoints.length === 0 && unplaced.length === 0) continue;

    const place = { areaId: area.id, areaLabel: area.roomZoneId };
    const notDry = [...areaPoints, ...unplaced].filter(([newest]) => newest.status !== "dry");
    if (unplaced.length > 0) {
      // No progress is claimed and no date given until the point is placed. A
      // wet one could be this area's, so it can't be called on track either.
      states.push({
        ...place,
        status: notDry.length > 0 ? "needs-attention" : "on-track",
        estimateLabel: BEING_CHECKED_LABEL,
      });
      continue;
    }
    if (notDry.length === 0) {
      states.push({ ...place, status: "on-track", estimateLabel: DRY_COMPLETE_ESTIMATE_LABEL });
      continue;
    }

    const forecasts = notDry.map((point) => forecastPoint(point, conditions, now));
    const status: AreaDryingStatus = forecasts.some(
      (f) => !f || f.behindBy > ON_TRACK_GAP_TOLERANCE,
    )
      ? "needs-attention"
      : "on-track";
    // The area is dry when its slowest point is. One point without a date
    // leaves the whole area without one.
    const dates = forecasts.map((f) => f?.dryOn ?? null);
    const dryOn = dates.every((d) => d !== null)
      ? new Date(Math.max(...dates.map((d) => d.getTime())))
      : null;
    states.push({
      ...place,
      status,
      estimateLabel: estimateFor(status, dryOn, input.timeZone ?? DEFAULT_TIME_ZONE),
    });
  }

  return states;
}

const BEING_CHECKED_LABEL = "Estimate: we're still checking this area's readings.";

function estimateFor(status: AreaDryingStatus, dryOn: Date | null, timeZone: string): string {
  if (!dryOn) {
    return status === "on-track"
      ? "Estimate: on track. We'll give you a date after the next reading."
      : "Estimate: needs attention. We need another reading before we can give you a date.";
  }
  const date = dryOn.toLocaleDateString("en-AU", { ...ESTIMATE_DATE_FORMAT, timeZone });
  return status === "on-track"
    ? `Estimate: on track — expected dry by ${date}.`
    : `Estimate: needs attention — revised estimate dry by ${date}.`;
}
