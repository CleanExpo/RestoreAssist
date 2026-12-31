/**
 * One rule for which MoistureReading units express moisture content and can be
 * compared with a drying goal (RA-8508). RH and CELSIUS are environmental, not
 * material moisture content. No unit recorded means a moisture-content reading:
 * the manual entry paths do not write a unit.
 */
const MC_UNITS = new Set(["PERCENT_MC", "WME", "PERCENT", "%MC", "MC"]);

export function isMoistureContentUnit(unit: string | null | undefined): boolean {
  if (!unit) return true;
  return MC_UNITS.has(unit.trim().toUpperCase());
}

const HUMIDITY_OR_TEMPERATURE_UNITS = new Set(["RH", "%RH", "CELSIUS"]);

/** A reading that is known not to measure the material at all. */
export function isHumidityOrTemperatureUnit(unit: string | null | undefined): boolean {
  return HUMIDITY_OR_TEMPERATURE_UNITS.has((unit ?? "").trim().toUpperCase());
}

/**
 * A reading with its own unit, for screens and captions: "12%", "55% RH",
 * "18 °C". A unit nobody recognises is printed as it was recorded.
 */
export function readingWithUnit(level: number, unit: string | null | undefined): string {
  if (isMoistureContentUnit(unit)) return `${level}%`;
  const key = (unit ?? "").trim().toUpperCase();
  if (key === "RH" || key === "%RH") return `${level}% RH`;
  if (key === "CELSIUS") return `${level} °C`;
  return `${level} ${(unit ?? "").trim()}`;
}

/** Every spelling a writer accepts, and what MoistureReading.unit then holds. */
const STORED_UNITS: Readonly<Record<string, string | null>> = {
  PERCENT_MC: "PERCENT_MC",
  "%MC": "PERCENT_MC",
  MC: "PERCENT_MC",
  WME: "WME",
  RH: "RH",
  "%RH": "RH",
  CELSIUS: "CELSIUS",
  // A bare percentage names no scale, so nothing is claimed about the meter.
  "": null,
  "%": null,
  PERCENT: null,
};

/**
 * The unit to store for a new reading (RA-9240). `null` means none was stated.
 * `undefined` means one was stated that is not known: the caller refuses the
 * reading, because storing it without its unit makes it a moisture reading.
 */
export function unitToStore(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return undefined;
  const key = value.trim().toUpperCase();
  return Object.hasOwn(STORED_UNITS, key) ? STORED_UNITS[key] : undefined;
}

export const UNKNOWN_UNIT_MESSAGE =
  "The reading's unit is not recognised. Use moisture content, WME, relative humidity or Celsius.";
