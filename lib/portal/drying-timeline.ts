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
import { pickReferenceReadings } from "@/lib/iicrc-dry-standards";
import {
  assessDryingGroups,
  locationKey,
  type AssessedGroup,
} from "@/lib/moisture/latest-monitoring-readings";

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

/**
 * "not-assessed" (RA-9240): the readings cannot show whether the area is dry, so
 * it is never called complete and gets no expected date.
 */
export type AreaDryingStatus = "on-track" | "needs-attention" | "not-assessed";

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

export const NOT_ASSESSED_ESTIMATE_LABEL =
  "No estimate yet: more moisture readings are needed for this area.";

/** Still wet after every projected day has passed: a date would be a guess. */
export const OVERDUE_ESTIMATE_LABEL =
  "Estimate: drying is taking longer than expected, so there is no date yet.";

export function isAreaAtDryingGoal(
  state: Pick<AreaDryingState, "estimateLabel">,
): boolean {
  return state.estimateLabel === DRY_COMPLETE_ESTIMATE_LABEL;
}

export interface DryingTimelineReadingInput {
  location: string;
  surfaceType: string;
  moistureLevel: number;
  recordedAt: Date | string;
  /** RA-8508: a reference reading from unaffected like material (sets the goal). */
  // Required keys (RA-8508 review): null means not recorded / not invalidated.
  isBaseline: boolean;
  unit: string | null;
  invalidatedAt: Date | string | null;
}

export interface DryingTimelineAreaInput {
  id: string;
  roomZoneId: string;
}

export interface BuildDryingTimelineInput {
  areas: DryingTimelineAreaInput[];
  readings: DryingTimelineReadingInput[];
  /** From DryingGoalRecord.targetCategory — defaults to "Category 2" when not yet set. */
  targetCategory?: string | null;
  /** From DryingGoalRecord.targetClass — defaults to "Class 2" when not yet set. */
  targetClass?: string | null;
  /** From DryingGoalRecord.materialTargets: the targets the certificate uses. */
  storedTargets?: Record<string, number> | null;
  /**
   * True when a row limit cut the readings short. A missing reading could be a
   * wet one, so no area is judged.
   */
  historyCutShort?: boolean;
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
  const category = input.targetCategory ?? DEFAULT_CATEGORY;
  const waterClass = input.targetClass ?? DEFAULT_CLASS;

  const states: AreaDryingState[] = [];
  // Reference readings set the goal; they are not themselves drying progress.
  const references = pickReferenceReadings(input.readings);

  for (const area of input.areas) {
    // RA-8536: an area can hold readings on several materials (timber floor,
    // plasterboard wall). Each material is judged on its own reading against
    // its own drying goal — never against another material's goal. RA-9240:
    // dryingGroups owns which reading that is, here and for the drying goal.
    const areaKey = locationKey(area.roomZoneId);
    const materials = assessDryingGroups(
      input.readings.filter((r) => locationKey(r.location) === areaKey),
      references,
      input.storedTargets,
    );

    if (materials.length === 0) continue;

    // Complete only when every monitored material is at its own goal.
    const allDry = materials.every((m) => m.status === "dry");
    const wetMaterials = materials.flatMap((m) =>
      m.status === "drying" || m.status === "wet"
        ? [projectMaterial(m, now, category, waterClass)]
        : [],
    );
    // One material nobody could judge leaves the area without a date.
    const notAssessed =
      input.historyCutShort || materials.some((m) => m.status === "not-assessed");
    const overdue = wetMaterials.some((m) => m.daysRemaining === 0);
    const behind =
      overdue || wetMaterials.some((m) => m.gap > ON_TRACK_GAP_TOLERANCE);
    const status: AreaDryingStatus =
      behind && !input.historyCutShort
        ? "needs-attention"
        : notAssessed
          ? "not-assessed"
          : "on-track";

    const estimateLabel = notAssessed
      ? NOT_ASSESSED_ESTIMATE_LABEL
      : allDry
        ? DRY_COMPLETE_ESTIMATE_LABEL
        : overdue
          ? OVERDUE_ESTIMATE_LABEL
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

interface MaterialProjection {
  /** MC percentage points above the expected target curve today. */
  gap: number;
  daysRemaining: number;
}

/**
 * Project one wet material from its own starting reading to its own drying goal
 * (the reference reading, else the stored target, else the guide value).
 */
function projectMaterial(
  { standing, start, projectFrom, goal, surfaceType }: AssessedGroup<DryingTimelineReadingInput>,
  now: Date,
  category: string,
  waterClass: string,
): MaterialProjection {
  if (!standing || !start || !projectFrom || !goal) {
    throw new Error("A wet material always has a standing reading and a goal");
  }
  const curveFrom = (from: DryingTimelineReadingInput) => ({
    curve: computeTargetCurve({
      initialMC: from.moistureLevel,
      materialType: surfaceType,
      category,
      waterClass,
      roomVolumeM3: DEFAULT_ROOM_VOLUME_M3,
      dehumidifierCapacityLpd: DEFAULT_DEHU_CAPACITY_LPD,
      goalMC: goal.target,
    }),
    daysElapsed: Math.max(
      0,
      Math.floor((now.getTime() - new Date(from.recordedAt).getTime()) / MS_PER_DAY),
    ),
  });

  // Progress is judged from where drying started; the date from projectFrom.
  const expected = curveFrom(start);
  const dayIndex = Math.min(expected.daysElapsed, expected.curve.daily.length - 1);
  const ahead = curveFrom(projectFrom);

  return {
    gap: standing.moistureLevel - expected.curve.daily[dayIndex].targetMC,
    daysRemaining: Math.max(ahead.curve.projectedCompletionDay - ahead.daysElapsed, 0),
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
