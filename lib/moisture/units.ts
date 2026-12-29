/**
 * One rule for which MoistureReading units express moisture content and can be
 * compared with a drying goal (RA-8508). RH and CELSIUS are environmental, not
 * material moisture content. No unit recorded means a moisture-content reading:
 * the manual entry paths do not write a unit.
 */
const MC_UNITS = new Set(["PERCENT_MC", "WME", "PERCENT", "%MC", "MC"]);

/** "% MC" and "%mc" are one unit. */
const unitName = (unit: string | null | undefined) => (unit ?? "").replace(/\s+/g, "").toUpperCase();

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

/**
 * A moisture level as people read it, with its meter scale when one is known.
 * `assumed` says the scale was worked out from the point's other readings, so
 * nobody takes it for something the technician recorded.
 */
export function moistureText(
  level: number | string,
  unit: string | null | undefined,
  assumed?: boolean,
): string {
  const scale = meterScale(unit);
  if (!scale) return `${level}%`;
  return `${level}% ${scale === "WME" ? "WME" : "MC"}${assumed ? " (scale assumed)" : ""}`;
}

/** Any reading in the unit it was taken in: moisture, humidity or temperature. */
export function readingText(level: number, unit: string | null | undefined, assumed?: boolean): string {
  if (isMoistureContentUnit(unit)) return moistureText(level, unit, assumed);
  const name = (unit ?? "").trim().toUpperCase();
  if (name === "CELSIUS") return `${level} °C`;
  if (name === "RH") return `${level}% RH`;
  // A unit starting with a percent sign sits against the number.
  return `${level}${name.startsWith("%") ? "" : " "}${(unit ?? "").trim()}`;
}

export function isMoistureContentUnit(unit: string | null | undefined): boolean {
  return !unit || MC_UNITS.has(unitName(unit));
}
