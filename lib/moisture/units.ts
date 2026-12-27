/**
 * One rule for which MoistureReading units express moisture content and can be
 * compared with a drying goal (RA-8508). RH and CELSIUS are environmental, not
 * material moisture content. No unit recorded means a moisture-content reading:
 * the manual entry paths do not write a unit.
 */
const MC_UNITS = new Set(["PERCENT_MC", "WME", "PERCENT", "%MC", "MC"]);

/**
 * The scale a moisture reading was taken on, as people read it. The same wall
 * reads differently on each, so one is never compared with the other. Null
 * means nobody recorded it: the manual entry screens don't ask.
 */
export type MeterScale = "WME" | "% MC";

export function meterScale(unit: string | null | undefined): MeterScale | null {
  const name = (unit ?? "").replace(/\s+/g, "").toUpperCase();
  if (name === "WME") return "WME";
  return ["PERCENT_MC", "%MC", "MC"].includes(name) ? "% MC" : null;
}

/** A moisture level as people read it, with its meter scale when one is known. */
export function moistureText(level: number, unit: string | null | undefined): string {
  const scale = meterScale(unit);
  return scale === "WME" ? `${level}% WME` : scale ? `${level}% MC` : `${level}%`;
}

export function isMoistureContentUnit(unit: string | null | undefined): boolean {
  if (!unit) return true;
  return MC_UNITS.has(unit.trim().toUpperCase());
}
