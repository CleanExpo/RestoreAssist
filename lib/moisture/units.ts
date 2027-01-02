/**
 * One rule for which MoistureReading units express moisture content and can be
 * compared with a drying goal (RA-8508). RH and CELSIUS are environmental, not
 * material moisture content. No unit recorded means a moisture-content reading:
 * the manual entry paths do not write a unit.
 */
const MC_UNITS = new Set(["PERCENT_MC", "WME", "PERCENT", "%MC", "MC"]);

/** "% MC" and "%mc" are one unit. */
const unitName = (unit: string | null | undefined) => (unit ?? "").replace(/\s+/g, "").toUpperCase();

export function isMoistureContentUnit(unit: string | null | undefined): boolean {
  return !unit || MC_UNITS.has(unitName(unit));
}

/**
 * The scale a moisture reading was taken on, as people read it. The same wall
 * reads differently on each, so one is never compared with the other. Null
 * means nobody recorded it.
 */
export type MeterScale = "WME" | "% MC";

export function meterScale(unit: string | null | undefined): MeterScale | null {
  const name = unitName(unit);
  if (name === "WME") return "WME";
  return ["PERCENT_MC", "%MC", "MC"].includes(name) ? "% MC" : null;
}

/** The same rule as a database filter: readings whose unit names a meter scale. */
export const NAMES_A_SCALE = {
  unit: { in: ["WME", "PERCENT_MC", "%MC", "% MC", "MC"], mode: "insensitive" as const },
};

/** A moisture level as people read it, with its meter scale when one is known. */
export function moistureText(level: number | string, unit: string | null | undefined): string {
  const scale = meterScale(unit);
  if (!scale) return `${level}% (scale not recorded)`;
  return `${level}% ${scale === "WME" ? "WME" : "MC"}`;
}
