/**
 * Per-area drying timeline — client-safe curated states (client portal Phase 5 / RA-6950).
 *
 * Projects each affected area's drying trajectory using the same IICRC S500
 * exponential-decay model as the technician-facing drying goal
 * (lib/drying/target-curve.ts), then collapses the projection into a curated
 * on-track / needs-attention state with a plain-English "estimate" label.
 *
 * Moisture-content readings are legal exhibits (drying logs) — this module
 * NEVER returns a raw reading or MC% value, only the derived state and a
 * calendar-date estimate.
 */

import { computeTargetCurve } from "@/lib/drying/target-curve";
import {
  isMoisture,
  judgeAsSigned,
  materialOf,
  readingKind,
  sameName,
  type DryingReading,
} from "@/lib/drying-goal/evidence";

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

export type AreaDryingStatus = "on-track" | "needs-attention" | "not-confirmed";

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
  /** Every reading on the job, with DRYING_READING_SELECT: another area's reference sets this one's goal. */
  readings: DryingReading[];
  /** From loadSharedRoomNames(). */
  sharedRoomNames: string[];
  /** From DryingGoalRecord: the goals set for the job, and the answers given at sign-off. */
  materialTargets?: unknown;
  finalReadingsSnapshot?: unknown;
  /**
   * The job has permanent monitoring points (return-visit rounds). A point does
   * not yet record which area it is in, so nothing here can say an area is dry
   * or on track: every area is "not confirmed". Pass one point or more.
   */
  points: { id: string }[];
  /** From DryingGoalRecord.targetCategory — defaults to "Category 2" when not yet set. */
  targetCategory?: string | null;
  /** From DryingGoalRecord.targetClass — defaults to "Class 2" when not yet set. */
  targetClass?: string | null;
  /** Injectable for deterministic tests; defaults to the current time. */
  now?: Date;
}

/**
 * Build the curated per-area drying timeline for the client portal.
 *
 * Areas with no moisture readings yet are omitted (nothing to project), except
 * on a job with monitoring points, where every area is listed as not confirmed.
 */
export function buildDryingTimeline(
  input: BuildDryingTimelineInput,
): AreaDryingState[] {
  if (input.points?.length) {
    return input.areas.map((area) => ({
      areaId: area.id,
      areaLabel: area.roomZoneId,
      status: "not-confirmed",
      estimateLabel: DRY_NOT_CONFIRMED_ESTIMATE_LABEL,
    }));
  }

  const now = input.now ?? new Date();
  const category = input.targetCategory ?? DEFAULT_CATEGORY;
  const waterClass = input.targetClass ?? DEFAULT_CLASS;

  // RA-9362: what is dry is decided by the sign-off's own judge, so the client
  // is never told an area is done that the technician couldn't sign.
  const { points } = judgeAsSigned(
    { rows: input.readings, sharedRoomNames: input.sharedRoomNames },
    input.materialTargets,
    input.finalReadingsSnapshot,
  );

  const kinds = firstAndNewest(input.readings);
  const states: AreaDryingState[] = [];

  for (const area of input.areas) {
    const here = points.filter(({ row }) => sameName(row.location, area.roomZoneId));
    if (here.length === 0) continue;

    const wet = here.filter((p) => p.status !== "at-goal" && p.status !== "measured-again");
    const allDry = wet.length === 0;
    const wetMaterials = [...new Set(wet.map(({ row }) => readingKind(row)))].map((kind) =>
      projectFrom(kinds.get(kind)!, now, category, waterClass),
    );
    const status: AreaDryingStatus = wetMaterials.some(
      (m) => m.gap > ON_TRACK_GAP_TOLERANCE,
    )
      ? "needs-attention"
      : "on-track";

    const estimateLabel = allDry
      ? DRY_COMPLETE_ESTIMATE_LABEL
      : buildProjectedEstimate(
          // The area is dry when its slowest material is.
          Math.max(...wetMaterials.map((m) => m.daysRemaining)),
          now,
          status,
        );

    states.push({
      areaId: area.id,
      areaLabel: area.roomZoneId,
      status,
      estimateLabel,
    });
  }

  return states;
}

interface Projection {
  /** MC percentage points above the expected target curve today. */
  gap: number;
  daysRemaining: number;
}

/**
 * The first and newest reading of each kind: place, depth, material and scale. A
 * wet point left behind by a later dry reading nearby keeps the area from being
 * complete, but how the drying is going is told by the newest reading. Of two
 * readings taken at one moment the wetter counts, as it does for the judge.
 */
function firstAndNewest(rows: DryingReading[]) {
  const kinds = new Map<string, { first: DryingReading; newest: DryingReading }>();
  for (const row of rows) {
    if (row.invalidatedAt || !isMoisture(row) || (row.isBaseline && !row.isMonitoringPoint)) continue;
    const kind = readingKind(row);
    const kept = kinds.get(kind);
    if (!kept) {
      kinds.set(kind, { first: row, newest: row });
      continue;
    }
    const sooner = row.recordedAt.getTime() - kept.first.recordedAt.getTime();
    const later = row.recordedAt.getTime() - kept.newest.recordedAt.getTime();
    if (sooner < 0 || (sooner === 0 && row.moistureLevel > kept.first.moistureLevel)) kept.first = row;
    if (later > 0 || (later === 0 && row.moistureLevel > kept.newest.moistureLevel)) kept.newest = row;
  }
  return kinds;
}

/** When a wet point should be dry, and how far behind it is. Says nothing about whether it is dry. */
function projectFrom(
  { first, newest }: { first: DryingReading; newest: DryingReading },
  now: Date,
  category: string,
  waterClass: string,
): Projection {
  const curve = computeTargetCurve({
    initialMC: first.moistureLevel,
    materialType: materialOf(first),
    category,
    waterClass,
    roomVolumeM3: DEFAULT_ROOM_VOLUME_M3,
    dehumidifierCapacityLpd: DEFAULT_DEHU_CAPACITY_LPD,
  });

  const daysElapsed = Math.max(
    0,
    Math.floor((now.getTime() - first.recordedAt.getTime()) / MS_PER_DAY),
  );
  const dayIndex = Math.min(daysElapsed, curve.daily.length - 1);
  const expectedTargetMC = curve.daily[dayIndex].targetMC;

  return {
    gap: newest.moistureLevel - expectedTargetMC,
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
