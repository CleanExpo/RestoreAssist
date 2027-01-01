/**
 * The drying goal each row of a report's moisture table is held to (RA-9363).
 *
 * The client's copy and the PDF print from different sources: the job's own
 * readings, or an older report's saved rows. Both go through here, and the goal
 * itself comes from the sign-off's rule.
 */
import { goalsFor, materialOf, type GoalReading } from "@/lib/drying-goal/evidence";
import {
  getDryStandard,
  getMoistureStatus,
  MOISTURE_GUIDE_VALUES,
  type DryingGoalBasis,
  type MoistureRowStatus,
} from "@/lib/iicrc-dry-standards";
import { isMoistureContentUnit, meterScale } from "@/lib/moisture/units";

const text = (...values: unknown[]) =>
  values.find((v): v is string => typeof v === "string" && v.trim() !== "") ?? "";

/**
 * The figure a row holds, or null. Older reports saved it under other names, and
 * as text such as "11%". Anything that isn't wholly a number is not guessed at.
 */
export function reportFigure(row: Record<string, unknown>): number | null {
  for (const value of [row.moistureLevel, row.value, row.reading, row.moisture]) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && /^\s*-?\d+(?:\.\d+)?\s*%?\s*$/.test(value)) return Number.parseFloat(value);
  }
  return null;
}

/** One row of either source. */
function reportReading(row: Record<string, unknown>): GoalReading {
  const at = new Date(text(row.date, row.readingDate));
  return {
    surfaceType: text(row.surfaceType, row.material, row.materialType),
    moistureLevel: reportFigure(row) ?? Number.NaN,
    unit: typeof row.unit === "string" ? row.unit : null,
    isBaseline: row.isBaseline === true,
    isMonitoringPoint: row.isMonitoringPoint === true,
    recordedAt: Number.isNaN(at.getTime()) ? new Date(0) : at,
    // Withdrawn readings are left out before either source gets here (`jobNamesScale` speaks for them).
    invalidatedAt: null,
  };
}

/** A moisture figure as the report prints it. WME is always named, because it isn't a moisture content. */
const reportLevel = (level: number, unit: string | null | undefined) =>
  `${level}%${meterScale(unit) === "WME" ? " WME" : ""}`;

/** Any reading as the report prints it: humidity and temperature keep their own unit. */
export function reportReadingText(level: number, unit: string | null | undefined): string {
  if (isMoistureContentUnit(unit)) return reportLevel(level, unit);
  const named = unit?.trim() ?? "";
  return `${level}${named.startsWith("%") ? "" : " "}${named}`;
}

const VERDICT = { dry: "WITHIN GOAL", drying: "MONITORING", wet: "ABOVE GOAL" } as const;

export interface ReportGoalRow {
  material: string;
  /** Null when the material's readings have nothing fair to be held to. */
  target: string | null;
  basis: DryingGoalBasis | null;
}

export function reportGoals(source: ReadonlyArray<Record<string, unknown>>) {
  const readings = source.map(reportReading);
  // No material reads below nothing, so a figure like that is a slip.
  const usable = (r: GoalReading) => r.moistureLevel >= 0;
  const isReference = (r: GoalReading) => r.isBaseline && !r.isMonitoringPoint;
  const { rows, references, measured, goalOf } = goalsFor(
    readings.filter(usable),
    {},
    source.some((row) => row.jobNamesScale === true),
  );

  /** The sign-off asks for a reference for a material the guide doesn't name. A report shows the general guide value. */
  const goalIn = (reading: GoalReading) => {
    const { goal, why } = goalOf(reading);
    return why === "not-in-guide"
      ? { target: getDryStandard(reading.surfaceType).dryThreshold, basis: "guide" as const }
      : goal;
  };

  /** Goal and verdict for the row at that place in the source. */
  const rowGoal = (index: number): { goalText: string; status: MoistureRowStatus } => {
    const reading = readings[index];
    const goal = isMoistureContentUnit(reading.unit) && usable(reading) ? goalIn(reading) : null;
    if (!goal) return { goalText: "—", status: isReference(reading) ? "REFERENCE" : "—" };
    // Held to the goal printed beside it. The guide only says how far above it counts as wet.
    const status = isReference(reading)
      ? "REFERENCE"
      : VERDICT[getMoistureStatus(reading.moistureLevel, materialOf(reading), goal.target)];
    return { goalText: `≤${reportLevel(goal.target, reading.unit)}`, status };
  };

  /** One row for each material and meter scale; the whole guide when nothing was measured. */
  const table = (): ReportGoalRow[] => {
    const rows = new Map<string, ReportGoalRow>();
    for (const reading of [...references.values(), ...measured]) {
      const material = materialOf(reading);
      if (!material) continue;
      const scale = meterScale(reading.unit);
      const key = JSON.stringify([material, scale]);
      if (rows.has(key)) continue;
      const goal = goalIn(reading);
      rows.set(key, {
        material,
        target: goal && `≤${goal.target}% ${scale === "WME" ? "WME" : "MC"}`,
        basis: goal && goal.basis,
      });
    }
    if (rows.size > 0) return [...rows.values()];
    return MOISTURE_GUIDE_VALUES.map((g) => ({
      material: g.label,
      target: `≤${g.dryThreshold}% MC`,
      basis: "guide" as const,
    }));
  };
  return { rowGoal, table, referenceRecorded: rows.some(isReference) };
}
