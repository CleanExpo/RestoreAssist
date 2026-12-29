/**
 * RA-8804: moisture readings kept in a report's own JSON, for a report whose
 * job has no readings of its own, ready to be judged.
 *
 * `readSavedReadings` finds the figures, whichever form saved them. The office
 * PDF, the client PDF and the client page all come through here, so they show
 * the same rows, set the same goals and give the same verdicts.
 */
import {
  canCompare,
  dryingGoalTableRows,
  moistureRowGoal,
  pickReferenceReadings,
  storedTargetsByMaterial,
  surfaceKey,
  type DryingGoalTableRow,
  type MoistureRowStatus,
} from "@/lib/iicrc-dry-standards";
import { meterScale, readingText } from "@/lib/moisture/units";
import { readSavedReadings } from "./saved-readings";

export interface StoredMoistureRow {
  location: string | null;
  /** The material as recorded. Null when none was: that is never "Other". */
  material: string | null;
  surfaceType: string | null;
  /** Null when what was saved isn't one plain figure, such as "12-18". */
  moistureLevel: number | null;
  /** The figure as printed; what isn't one plain figure is shown as saved. */
  readingText: string;
  unit: string | null;
  isBaseline: boolean;
  /** The target typed beside the reading on the monitoring form. */
  savedTarget: number | null;
  /** ISO time, or null when none was recorded. */
  date: string | null;
}

export type JudgedStoredRow = StoredMoistureRow & { goalText: string; status: MoistureRowStatus };

type Rec = Record<string, unknown>;

const isRec = (v: unknown): v is Rec => v !== null && typeof v === "object" && !Array.isArray(v);

/** A number, or text that is nothing but one, with or without a percent sign. */
const figure = (value: string | null): number | null =>
  value !== null && /^\d+(\.\d+)?\s*%?$/.test(value) ? Number.parseFloat(value) : null;

const time = (value: string | null): string | null => {
  const at = new Date(value ?? NaN);
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
};

/**
 * Old reports also kept rows under keys of their own, and named a figure
 * "moisture", or "wme", which names its scale too.
 */
function rowsIn(stored: unknown): Rec[] {
  const list = isRec(stored)
    ? Array.isArray(stored.moistureReadings) ? stored.moistureReadings : Object.values(stored)
    : stored;
  if (!Array.isArray(list)) return [];
  const named = ["reading", "moistureContent", "moistureLevel", "value", "moisture"];
  return list.filter(isRec).map((r) => ({
    ...r,
    value: r.value ?? r.moisture,
    unit: r.unit ?? (r.wme != null && named.every((key) => r[key] == null) ? "WME" : undefined),
  }));
}

/** `stored` is the parsed column. A row without a figure is not a reading. */
export function storedMoistureRows(stored: unknown): StoredMoistureRow[] {
  return readSavedReadings({ moistureReadings: rowsIn(stored) }).moisture.map((r) => {
    const moistureLevel = figure(r.value);
    return {
      location: r.location,
      material: r.material,
      surfaceType: r.material,
      moistureLevel,
      readingText: moistureLevel === null ? r.value : readingText(moistureLevel, r.unit),
      unit: r.unit,
      isBaseline: r.isBaseline === true,
      savedTarget: figure(r.savedTarget),
      date: time(r.recordedAt),
    };
  });
}

/**
 * Each row with its goal and verdict, and the goal table that goes with them.
 * `materialTargets`: the goals stored for the job.
 *
 * A saved copy doesn't say which point or visit each figure was, so it can show
 * that something was above its goal but never that it was dry.
 */
export function judgeStoredRows(
  rows: ReadonlyArray<StoredMoistureRow>,
  materialTargets?: unknown,
): { readings: JudgedStoredRow[]; goalRows: DryingGoalTableRow[] } {
  const candidates = rows.flatMap((r) =>
    r.moistureLevel === null
      ? []
      : { ...r, moistureLevel: r.moistureLevel, invalidatedAt: null, recordedAt: r.date },
  );
  const references = pickReferenceReadings(candidates);
  const jobTargets = storedTargetsByMaterial(materialTargets);
  // The target typed beside a row can make its goal stricter, never looser. It
  // was typed, not measured, so it is never passed off as a reference reading.
  const goalOf = (r: StoredMoistureRow) => {
    const own = moistureRowGoal(r, references, jobTargets);
    const typed = r.savedTarget;
    if (typed === null || !own.goal || !canCompare(own.goal) || typed >= own.goal.target) return own;
    return { ...moistureRowGoal(r, {}, { [surfaceKey(r.surfaceType)]: typed }), typed: true };
  };
  // One line per material and scale, with the strictest goal any of its rows has.
  const goals = new Map<string, DryingGoalTableRow>();
  const readings = rows.map((r) => {
    const { goalText, status, goal, ...from } = goalOf(r);
    const material = surfaceKey(r.surfaceType);
    if (goal && material) {
      const scale = meterScale(r.unit);
      const target = canCompare(goal) ? goal.target : null;
      const basis = "typed" in from ? ("typed" as const) : goal.basis;
      // A typed limit has a line of its own, so it never hides the reference.
      const name = JSON.stringify([material, scale, basis === "typed"]);
      const before = goals.get(name)?.target;
      if (before === undefined || (before !== null && (target === null || target < before))) {
        goals.set(name, {
          material,
          target,
          scale,
          basis,
          ...(target === null && { needs: goalText }),
        });
      }
    }
    return { ...r, goalText, status: status === "WITHIN GOAL" ? ("NOT COMPARED" as const) : status };
  });
  return { readings, goalRows: goals.size > 0 ? [...goals.values()] : dryingGoalTableRows([]) };
}

/** What a shortened list of readings has to say. Null when nothing was left out. */
export const moistureOmittedNotice = (omitted: number | null | undefined): string | null =>
  omitted && omitted > 0
    ? `${omitted.toLocaleString("en-AU")} earlier reading${omitted === 1 ? " is" : "s are"} not shown here. The latest reading of every point is.`
    : null;
