/**
 * Per-area drying timeline — client-safe curated states (client portal Phase 5 / RA-6950).
 *
 * Projects each affected area's drying trajectory using the same IICRC S500
 * exponential-decay model as the technician-facing drying goal
 * (lib/drying/target-curve.ts), then collapses the projection into a curated
 * on-track / needs-attention / awaiting-reading / not-confirmed state with a
 * plain-English "estimate" label.
 *
 * Moisture-content readings are legal exhibits (drying logs) — this module
 * NEVER returns a raw reading or MC% value, only the derived state and a
 * calendar-date estimate.
 */

import { computeTargetCurve } from "@/lib/drying/target-curve";
import type { Prisma } from "@prisma/client";
import { isProgressReading } from "@/lib/iicrc-dry-standards";
import {
  assessAreaDrying,
  assessCurrentDrying,
  type ActivePoint,
  type CURRENT_DRYING_JOB_SELECT,
  type CurrentDryingRow,
} from "@/lib/moisture/current-drying";
import { spotKey } from "@/lib/moisture/latest-monitoring-readings";

const DEFAULT_CATEGORY = "Category 2";
const DEFAULT_CLASS = "Class 2";
// S500:2021 §12.2.2 reference conditions used by the target-curve model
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

const MS_PER_DAY = 86_400_000;

const ESTIMATE_DATE_FORMAT: Intl.DateTimeFormatOptions = {
  day: "2-digit",
  month: "long",
  year: "numeric",
};

export type AreaDryingStatus = "on-track" | "needs-attention" | "awaiting-reading" | "not-confirmed";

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

/** Every measured spot is dry, but one monitoring point has no valid reading. */
export const DRY_UNREAD_ESTIMATE_LABEL =
  "Estimate: waiting on a moisture reading in this area.";

/** This area reads dry, but the drying check on the job is not finished. */
export const DRY_NOT_CONFIRMED_ESTIMATE_LABEL =
  "Estimate: drying not confirmed for this area yet.";

export function isAreaAtDryingGoal(
  state: Pick<AreaDryingState, "estimateLabel">,
): boolean {
  return state.estimateLabel === DRY_COMPLETE_ESTIMATE_LABEL;
}

export interface DryingTimelineAreaInput {
  id: string;
  roomZoneId: string;
}

export interface BuildDryingTimelineInput {
  areas: DryingTimelineAreaInput[];
  readings: CurrentDryingRow[];
  /** The points that need a reading (not removed). */
  points?: ActivePoint[];
  openVisit?: { visitNumber: number } | null;
  /** From DryingGoalRecord.materialTargets, as certification uses them. */
  materialTargets?: Record<string, number> | null;
  /** From DryingGoalRecord.targetCategory — defaults to "Category 2" when not yet set. */
  targetCategory?: string | null;
  /** From DryingGoalRecord.targetClass — defaults to "Class 2" when not yet set. */
  targetClass?: string | null;
  /** Injectable for deterministic tests; defaults to the current time. */
  now?: Date;
}

/** The DryingGoalRecord columns the timeline uses. */
export const DRYING_TIMELINE_GOAL_SELECT = {
  targetCategory: true,
  targetClass: true,
  materialTargets: true,
} as const;

/** Timeline input from a job selected with CURRENT_DRYING_JOB_SELECT. */
export function dryingTimelineInput(
  job: Prisma.InspectionGetPayload<{ select: typeof CURRENT_DRYING_JOB_SELECT }> & {
    affectedAreas: DryingTimelineAreaInput[];
  },
  goal:
    | Prisma.DryingGoalRecordGetPayload<{ select: typeof DRYING_TIMELINE_GOAL_SELECT }>
    | null
    | undefined,
): BuildDryingTimelineInput {
  return {
    areas: job.affectedAreas,
    readings: job.moistureReadings,
    points: job.moisturePoints,
    openVisit: job.siteVisits[0] ?? null,
    materialTargets: goal?.materialTargets as Record<string, number> | null | undefined,
    targetCategory: goal?.targetCategory,
    targetClass: goal?.targetClass,
  };
}

/**
 * Build the curated per-area drying timeline for the client portal.
 *
 * Whether an area is dry is certification's answer (assessAreaDrying). This
 * only words it, and projects when a wet area should be dry.
 */
export function buildDryingTimeline(
  input: BuildDryingTimelineInput,
): AreaDryingState[] {
  const now = input.now ?? new Date();
  const category = input.targetCategory ?? DEFAULT_CATEGORY;
  const waterClass = input.targetClass ?? DEFAULT_CLASS;
  const current = assessCurrentDrying(
    input.readings,
    input.points ?? [],
    input.materialTargets ?? {},
    input.openVisit ?? null,
  );
  const labels = new Map(input.areas.map((a) => [a.id, a.roomZoneId]));

  return assessAreaDrying(current, input.areas).map((area): AreaDryingState => {
    const base = { areaId: area.areaId, areaLabel: labels.get(area.areaId) ?? "" };
    switch (area.state) {
      case "dry":
        return { ...base, status: "on-track", estimateLabel: DRY_COMPLETE_ESTIMATE_LABEL };
      case "awaiting-reading":
        return { ...base, status: "awaiting-reading", estimateLabel: DRY_UNREAD_ESTIMATE_LABEL };
      case "not-confirmed":
        return { ...base, status: "not-confirmed", estimateLabel: DRY_NOT_CONFIRMED_ESTIMATE_LABEL };
      case "wet": {
        const spots = area.failing.map((latest) =>
          projectSpot(latest, input.readings, now, category, waterClass),
        );
        const status: AreaDryingStatus = spots.some((s) => s.gap > ON_TRACK_GAP_TOLERANCE)
          ? "needs-attention"
          : "on-track";
        // The area is dry when its slowest spot is.
        const days = Math.max(...spots.map((s) => s.daysRemaining));
        return { ...base, status, estimateLabel: buildProjectedEstimate(days, now, status) };
      }
    }
  });
}

/** Where a wet spot sits against the curve from its own first reading. */
function projectSpot(
  latest: CurrentDryingRow,
  readings: CurrentDryingRow[],
  now: Date,
  category: string,
  waterClass: string,
): { gap: number; daysRemaining: number } {
  const key = spotKey(latest);
  const at = (r: CurrentDryingRow) => new Date(r.recordedAt).getTime();
  const earliest = readings
    .filter((r) => isProgressReading(r) && spotKey(r) === key)
    .reduce((first, r) => (at(r) < at(first) ? r : first), latest);

  const curve = computeTargetCurve({
    initialMC: earliest.moistureLevel,
    materialType: earliest.surfaceType,
    category,
    waterClass,
    roomVolumeM3: DEFAULT_ROOM_VOLUME_M3,
    dehumidifierCapacityLpd: DEFAULT_DEHU_CAPACITY_LPD,
  });
  const daysElapsed = Math.max(0, Math.floor((now.getTime() - at(earliest)) / MS_PER_DAY));
  const dayIndex = Math.min(daysElapsed, curve.daily.length - 1);
  return {
    gap: latest.moistureLevel - curve.daily[dayIndex].targetMC,
    daysRemaining: Math.max(curve.projectedCompletionDay - daysElapsed, 0),
  };
}

function buildProjectedEstimate(
  daysRemaining: number,
  now: Date,
  status: AreaDryingStatus,
): string {
  const estimatedDryDate = new Date(now.getTime() + daysRemaining * MS_PER_DAY);
  const formattedDate = estimatedDryDate.toLocaleDateString(
    "en-AU",
    ESTIMATE_DATE_FORMAT,
  );

  return status === "on-track"
    ? `Estimate: on track — expected dry by ${formattedDate}.`
    : `Estimate: needs attention — revised estimate dry by ${formattedDate}.`;
}
