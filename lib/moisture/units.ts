/**
 * One rule for which MoistureReading units express moisture content and can be
 * compared with a drying goal (RA-8508). RH and CELSIUS are environmental, not
 * material moisture content. No unit recorded means a moisture-content reading:
 * the manual entry paths do not write a unit.
 */
const MC_UNITS = new Set(["PERCENT_MC", "WME", "PERCENT", "%", "%MC", "MC"]);

export function isMoistureContentUnit(
  unit: string | null | undefined,
): boolean {
  if (!unit) return true;
  return MC_UNITS.has(unit.trim().toUpperCase());
}

/**
 * A reading as a table prints it: only moisture content is a percentage, any
 * other quantity carries its own unit.
 */
export function moistureReadingText(level: unknown, unit: unknown): string {
  if (level === null || level === undefined || level === "") return "—";
  const named = typeof unit === "string" ? unit.trim() : "";
  return isMoistureContentUnit(named) ? `${level}%` : `${level} ${named}`;
}
