/**
 * The moisture table of a report, and the drying goal each row is held to (RA-9363).
 *
 * The client's copy and the PDF print from different sources: the job's own
 * readings, or an older report's saved rows. Both go through here. The rows are
 * read by the saved-readings reader, and the goal comes from the sign-off's rule.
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
import { parseJson, reportMoistureItems, toMoisture } from "@/lib/reports/saved-readings";

export interface ReportMoistureRow {
  location: string | null;
  material: string | null;
  surfaceType: string | null;
  /** Null when what was saved isn't wholly a number. It is never guessed at. */
  moistureLevel: number | null;
  unit: string | null;
  isBaseline: boolean;
  isMonitoringPoint: boolean;
  date: string | null;
  readingText: string;
  goalText: string;
  status: MoistureRowStatus;
}

export interface ReportGoalRow {
  material: string;
  /** Null when the material's readings have nothing fair to be held to. */
  target: string | null;
  basis: DryingGoalBasis | null;
}

export type ReportMoisture = ReturnType<typeof reportMoisture>;

const VERDICT = { dry: "WITHIN GOAL", drying: "MONITORING", wet: "ABOVE GOAL" } as const;

/** Older reports saved figures as text, such as "11%" or ".5". */
function figure(saved: string): number | null {
  const value = /^-?(?:\d+\.?\d*|\.\d+)\s*%?$/.test(saved) ? Number.parseFloat(saved) : Number.NaN;
  return Number.isFinite(value) ? value : null;
}

/** WME is always named, because it isn't a moisture content. Humidity and temperature keep their own unit. */
function inUnit(level: number, unit: string | null): string {
  if (isMoistureContentUnit(unit)) return `${level}%${meterScale(unit) === "WME" ? " WME" : ""}`;
  return `${level}${unit?.startsWith("%") ? "" : " "}${unit ?? ""}`;
}

/** Every saved record: an array, the initial-entry envelope, or rows keyed by name. */
function records(source: unknown): Record<string, unknown>[] {
  const parsed = parseJson(source);
  const items = reportMoistureItems(parsed);
  const keyed = items.length === 0 && parsed && typeof parsed === "object" ? Object.values(parsed) : items;
  return keyed.filter((r): r is Record<string, unknown> => r !== null && typeof r === "object" && !Array.isArray(r));
}

/** A figure saved under the name "wme" was read on that scale. */
const unitOf = (raw: Record<string, unknown>, unit: string | null) =>
  unit ?? (raw.wme !== null && raw.wme !== undefined && raw.wme !== "" ? "WME" : null);

/**
 * The guide's own materials, as the office form spells them. A report must not
 * hold them to the looser general value. As in the sign-off, a reference saved
 * under one name never sets a goal for the other.
 */
const SPELT: Record<string, string> = { drywall: "plasterboard", "particle board": "particleboard" };
const guideName = (typed: string) => {
  const name = typed.trim().toLowerCase().replace(/\s+/g, " ");
  return Object.hasOwn(SPELT, name) ? SPELT[name] : typed;
};

/** @param scaleNamedElsewhere True when a reading that isn't in `source`, such as a withdrawn one, names its scale. */
export function reportMoisture(source: unknown, scaleNamedElsewhere = false) {
  const saved = records(source);
  const read = saved.flatMap((raw) => {
    const found = toMoisture(raw, "report");
    if (!found) return [];
    const row = { ...found, unit: unitOf(raw, found.unit) };
    const at = new Date(row.recordedAt ?? Number.NaN);
    const surfaceType = typeof raw.surfaceType === "string" ? raw.surfaceType.trim() || null : null;
    const moistureLevel = figure(row.value);
    const goal: GoalReading = {
      surfaceType: surfaceType ?? row.material ?? "",
      moistureLevel: moistureLevel ?? Number.NaN,
      unit: row.unit,
      isBaseline: row.isBaseline === true,
      isMonitoringPoint: row.isMonitoringPoint === true,
      recordedAt: Number.isNaN(at.getTime()) ? new Date(0) : at,
      // The reader leaves withdrawn readings out.
      invalidatedAt: null,
    };
    return [{ row, surfaceType, moistureLevel, goal }];
  });

  // No material reads below nothing, so a figure like that is a slip.
  const usable = (r: GoalReading) => r.moistureLevel >= 0;
  const isReference = (r: GoalReading) => r.isBaseline && !r.isMonitoringPoint && isMoistureContentUnit(r.unit);
  const { rows: judged, references, measured, goalOf } = goalsFor(
    read.map((r) => r.goal).filter(usable),
    {},
    // A row with no figure, or a withdrawn one, still says which scales the job used.
    scaleNamedElsewhere || saved.some((raw) => meterScale(unitOf(raw, typeof raw.unit === "string" ? raw.unit : null)) !== null),
  );

  /** The sign-off asks for a reference for a material the guide doesn't name. A report shows the general guide value. */
  const goalIn = (reading: GoalReading) => {
    const { goal, why } = goalOf(reading);
    if (goal?.basis === "reference") return goal;
    // The guide never stands in for a reference to the same material that can't be used, or is saved under its other name.
    const name = guideName(materialOf(reading));
    if (read.some((r) => isReference(r.goal) && guideName(materialOf(r.goal)) === name)) return null;
    return why === "not-in-guide" ? { target: getDryStandard(name).dryThreshold, basis: "guide" as const } : goal;
  };

  const verdict = (reading: GoalReading): { goalText: string; status: MoistureRowStatus } => {
    const goal = isMoistureContentUnit(reading.unit) && usable(reading) ? goalIn(reading) : null;
    if (!goal) return { goalText: "—", status: isReference(reading) ? "REFERENCE" : "—" };
    return {
      goalText: `≤${inUnit(goal.target, reading.unit)}`,
      // Held to the goal printed beside it. The guide only says how far above it counts as wet.
      status: isReference(reading)
        ? "REFERENCE"
        : VERDICT[getMoistureStatus(reading.moistureLevel, guideName(materialOf(reading)), goal.target)],
    };
  };
  const rows = read.map(({ row, surfaceType, moistureLevel, goal }): ReportMoistureRow => ({
    location: row.location,
    material: row.material,
    surfaceType,
    moistureLevel,
    unit: row.unit,
    isBaseline: goal.isBaseline,
    isMonitoringPoint: goal.isMonitoringPoint,
    date: row.recordedAt,
    readingText: moistureLevel === null ? row.value : inUnit(moistureLevel, row.unit),
    // The monitoring form kept a target of its own, which may be stricter. Neither is right to judge by alone.
    ...(row.savedTarget === null ? verdict(goal) : { goalText: "—", status: "—" as const }),
  }));

  /** One row for each material and meter scale; the whole guide when nothing was measured. */
  const goals = new Map<string, ReportGoalRow>();
  const unusedReferences = judged.filter((r) => isReference(r) && !measured.some((m) => materialOf(m) === materialOf(r)));
  for (const reading of [...references.values(), ...measured, ...unusedReferences]) {
    const material = materialOf(reading);
    const scale = meterScale(reading.unit);
    const key = JSON.stringify([material, scale]);
    if (!material || goals.has(key)) continue;
    const goal = goalIn(reading);
    goals.set(key, {
      material,
      target: goal && `≤${goal.target}% ${scale === "WME" ? "WME" : "MC"}`,
      basis: goal && goal.basis,
    });
  }
  const guide = MOISTURE_GUIDE_VALUES.map((g) => ({ material: g.label, target: `≤${g.dryThreshold}% MC`, basis: "guide" as const }));
  return {
    rows,
    goals: goals.size > 0 ? [...goals.values()] : guide,
    /** True even when the reference can't be used. */
    referenceRecorded: read.some((r) => isReference(r.goal)),
  };
}
