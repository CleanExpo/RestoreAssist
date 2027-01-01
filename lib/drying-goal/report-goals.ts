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
  materialKey,
  moistureRowGoal,
  MOISTURE_GUIDE_VALUES,
  type DryingGoalBasis,
  type MoistureRowStatus,
} from "@/lib/iicrc-dry-standards";
import { isMoistureContentUnit, meterScale } from "@/lib/moisture/units";

const number = (...values: unknown[]) => {
  const first = values.find((v) => v !== null && v !== undefined && v !== "");
  return typeof first === "number" ? first : Number.parseFloat(String(first ?? ""));
};

const text = (...values: unknown[]) =>
  values.find((v): v is string => typeof v === "string" && v.trim() !== "") ?? "";

/** One row of either source. Older reports saved the same figure under other names. */
function reportReading(row: Record<string, unknown>): GoalReading {
  const at = new Date(text(row.date, row.readingDate));
  return {
    surfaceType: text(row.surfaceType, row.material, row.materialType),
    moistureLevel: number(row.moistureLevel, row.value, row.reading, row.moisture),
    unit: typeof row.unit === "string" ? row.unit : null,
    isBaseline: row.isBaseline === true,
    isMonitoringPoint: row.isMonitoringPoint === true,
    recordedAt: Number.isNaN(at.getTime()) ? new Date(0) : at,
    // Withdrawn readings are left out before either source gets here.
    invalidatedAt: null,
  };
}

/** A figure as the report prints it. WME is always named, because it isn't a moisture content. */
export const reportLevel = (level: number | string, unit: string | null | undefined) =>
  `${level}%${meterScale(unit) === "WME" ? " WME" : ""}`;

export interface ReportGoalRow {
  material: string;
  /** Null when the material's readings have nothing fair to be held to. */
  target: string | null;
  basis: DryingGoalBasis | null;
}

export function reportGoals(source: ReadonlyArray<Record<string, unknown>>) {
  const readings = source.map(reportReading);
  const usable = readings.filter((r) => Number.isFinite(r.moistureLevel));
  const { references, measured, goalOf } = goalsFor(usable);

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
    const isReference = reading.isBaseline && !reading.isMonitoringPoint;
    const goal = isMoistureContentUnit(reading.unit) ? goalIn(reading) : null;
    if (!goal) return { goalText: "—", status: isReference ? "REFERENCE" : "—" };
    const { status } = moistureRowGoal(
      { ...reading, isBaseline: isReference },
      goal.basis === "reference" ? { [materialKey(reading.surfaceType)]: goal.target } : {},
    );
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
  return { rowGoal, table };
}
