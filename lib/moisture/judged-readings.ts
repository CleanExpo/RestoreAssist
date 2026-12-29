/**
 * RA-8804: the one judge of a job's moisture readings.
 *
 * Every screen, report and message that says a reading is dry, or a room is, asks
 * here. It uses the same points, references, scales and stored goals as the
 * sign-off (lib/drying-goal/evidence.ts), so none of them can call a job dry
 * while the sign-off still holds it.
 */
import {
  ROW_STATUS,
  goalLabel,
  goalText,
  isProgressReading,
  pickReferenceReadings,
  readingGoalStatus,
  storedTargetFor,
  storedTargetsByMaterial,
  type DryingGoal,
  type GoalStatus,
  type MoistureRowStatus,
} from "@/lib/iicrc-dry-standards";
import {
  dryingPoints,
  withPointScales,
  type MoistureReadingRow,
  type PointMarks,
} from "@/lib/moisture/latest-monitoring-readings";
import { isMoistureContentUnit, readingText } from "@/lib/moisture/units";
import { toNormalizedMoistureMapPoint } from "@/lib/nir-moisture-map-coordinates";

/** What a reading says about the job. Only "moisture" ones are judged. */
export type ReadingRole = "moisture" | "reference" | "environment" | "withdrawn";

export interface JudgedReading<T> {
  /** The reading, on the scale it is judged on (`unitAssumed` when worked out). */
  row: T & PointMarks;
  role: ReadingRole;
  /** Null unless the role is "moisture". */
  goal: DryingGoal | null;
  status: GoalStatus | null;
  /** The newest reading of its point: the ones that say how the job is now. */
  current: boolean;
  /** It would be dry, but a change to the job's readings isn't confirmed yet. */
  waiting?: true;
}

export interface JudgedReadings<T> {
  /** Every reading, in the order given. */
  readings: JudgedReading<T>[];
  /** The monitored points, each with its readings newest first. */
  points: JudgedReading<T>[][];
  references: Record<string, number>;
}

function roleOf(r: Pick<MoistureReadingRow, "unit" | "isBaseline" | "invalidatedAt">): ReadingRole {
  if (r.invalidatedAt) return "withdrawn";
  if (!isMoistureContentUnit(r.unit)) return "environment";
  return isProgressReading(r) ? "moisture" : "reference";
}

/** A valid reading of how wet the job's own material is. */
export const isMoistureProgress = (
  r: Pick<MoistureReadingRow, "unit" | "isBaseline" | "invalidatedAt">,
): boolean => roleOf(r) === "moisture";

export function judgeReadings<T extends MoistureReadingRow>(
  rows: ReadonlyArray<T>,
  materialTargets?: unknown,
): JudgedReadings<T> {
  const references = pickReferenceReadings(rows);
  const stored = storedTargetsByMaterial(materialTargets);
  const found = dryingPoints(rows.filter((r) => isMoistureContentUnit(r.unit)));
  const marks = new Map(found.flat().map((r) => [r.id, r]));
  const scaled = withPointScales(rows).map((r) => {
    const { unplaced, scaleUnclear } = marks.get(r.id) ?? {};
    return { ...r, ...(unplaced && { unplaced }), ...(scaleUnclear && { scaleUnclear }) };
  });
  const judgedById = new Map<string, JudgedReading<T>>();
  const readings = scaled.map((row): JudgedReading<T> => {
    const role = roleOf(row);
    const judged: JudgedReading<T> =
      role === "moisture"
        ? {
            row,
            role,
            ...readingGoalStatus(row, references, storedTargetFor(stored, row.surfaceType)),
            current: false,
          }
        : { row, role, goal: null, status: null, current: false };
    judgedById.set(row.id, judged);
    return judged;
  });
  const points = found.map((point) => point.map((r) => judgedById.get(r.id)!));
  for (const [newest] of points) newest.current = true;
  return { readings, points, references };
}

/** The newest reading of every point: how the job stands now. */
export function currentReadings<T>({ points }: JudgedReadings<T>): JudgedReading<T>[] {
  return points.map(([newest]) => newest);
}

type ScreenReading = Pick<MoistureReadingRow, "id" | "location" | "surfaceType" | "moistureLevel"> &
  Partial<Omit<MoistureReadingRow, "isBaseline">> & { isBaseline?: boolean | null };

/**
 * A job page's own list, judged as it stands on screen, a reading just added
 * and not yet saved included. The job API selects every field; what a new
 * reading leaves out was not recorded.
 *
 * `settled` is false while a reading is being added, moved or deleted, or waits
 * on the device: nothing is called dry until the list is known to be right.
 */
export function judgeScreenReadings<T extends ScreenReading>(
  rows: ReadonlyArray<T>,
  materialTargets?: unknown,
  settled = true,
) {
  const judged = judgeReadings(
    rows.map((r) => ({
      ...r,
      depth: r.depth ?? null,
      sketchRoomId: r.sketchRoomId ?? null,
      mapX: r.mapX ?? null,
      mapY: r.mapY ?? null,
      unit: r.unit ?? null,
      isBaseline: r.isBaseline ?? false,
      invalidatedAt: r.invalidatedAt ?? null,
    })),
    materialTargets,
  );
  if (settled) return judged;
  type Judged = (typeof judged.readings)[number];
  const held = (r: Judged): Judged =>
    r.status === "dry" ? { ...r, status: "unresolved", waiting: true } : r;
  return { ...judged, readings: judged.readings.map(held), points: judged.points.map((p) => p.map(held)) };
}

/**
 * Readings where a form's map has them now, saved or not. One that isn't on the
 * map has no place, whatever was saved before.
 */
export function readingsAsPinned<T extends { id: string }>(
  readings: ReadonlyArray<T>,
  points: ReadonlyArray<{ id: string; x: number; y: number }>,
) {
  return readings.map((r) => {
    const point = points.find((p) => p.id === r.id);
    const { mapX, mapY } = point ? toNormalizedMoistureMapPoint(point) : { mapX: null, mapY: null };
    return { ...r, mapX, mapY, notes: null };
  });
}

/** A reading as a table or report prints it, so every one says the same. */
export function printedReading({ row, role, goal, status }: JudgedReading<MoistureReadingRow>): {
  readingText: string;
  goalText: string;
  status: MoistureRowStatus;
} {
  const named: Partial<Record<ReadingRole, MoistureRowStatus>> = {
    reference: "REFERENCE",
    withdrawn: "WITHDRAWN",
  };
  return {
    readingText: readingText(row.moistureLevel, row.unit, row.unitAssumed),
    goalText: goal ? goalText(goal, row.unit) : "—",
    status: status ? ROW_STATUS[status] : (named[role] ?? "—"),
  };
}

/** The wettest material reading now, among the points that pass `match`. */
export function wettestNow<T extends MoistureReadingRow>(
  judged: JudgedReadings<T>,
  match: (row: T) => boolean,
): T | undefined {
  return currentReadings(judged)
    .map(({ row }) => row as T)
    .filter(match)
    .sort((a, b) => b.moistureLevel - a.moistureLevel)[0];
}

const VERDICT: Record<GoalStatus, string> = {
  dry: "At goal",
  drying: "Above goal",
  wet: "Wet",
  unresolved: "Can't compare",
};

/** What a reading says, in words: "Above goal (reference ≤12% WME)". */
export function verdictText({ row, role, goal, status, waiting }: JudgedReading<MoistureReadingRow>): string {
  if (waiting) return "Not known until the latest readings are checked";
  if (role === "reference") return "Reference reading";
  if (role === "withdrawn") return "Withdrawn";
  if (!goal || !status) return "Not a moisture reading";
  return `${VERDICT[status]} (${goalLabel(goal, row.unit)})`;
}
