/**
 * RA-7713 part 9 — one environmental reading for display.
 *
 * GET /api/inspections/[id] returns `environmentalData` as an ARRAY: the
 * relation became a time series in RA-1383 (EnvironmentalData[]). The job page
 * still read it as a single object, so every field was `undefined` and the
 * panel rendered "Temperature °C · Humidity %" with no numbers. The demo
 * inspection still returns a single object, so both shapes are accepted.
 */

export interface EnvironmentalReading {
  id?: string;
  ambientTemperature: number | null;
  humidityLevel: number | null;
  dewPoint: number | null;
  airCirculation: boolean | null;
  weatherConditions?: string | null;
  notes?: string | null;
  recordedAt?: string | null;
  createdAt?: string | null;
}

function parseTime(value: string | null | undefined): number {
  const t = Date.parse(value ?? "");
  return Number.isNaN(t) ? -Infinity : t;
}

function timeOf(r: EnvironmentalReading): number {
  return parseTime(r.recordedAt ?? r.createdAt);
}

// RA-7744: two readings can share a recordedAt; createdAt breaks the tie so
// the answer does not depend on the order the database returned them in.
function isLater(r: EnvironmentalReading, than: EnvironmentalReading): boolean {
  const a = timeOf(r);
  const b = timeOf(than);
  if (a !== b) return a > b;
  const c = parseTime(r.createdAt);
  const d = parseTime(than.createdAt);
  if (c !== d) return c > d;
  // Both times can coincide. The row id is the last, stable tie-break so the
  // answer never depends on the order the database returned the rows in.
  return (r.id ?? "") > (than.id ?? "");
}

/** The most recent reading, or null when there is none. */
export function latestEnvironmentalReading(
  value: EnvironmentalReading | EnvironmentalReading[] | null | undefined,
): EnvironmentalReading | null {
  if (!value) return null;
  if (!Array.isArray(value)) return value;
  if (value.length === 0) return null;
  return value.reduce((latest, r) => (isLater(r, latest) ? r : latest));
}

/** "—" only when the value is genuinely missing. */
export function formatEnvironmentalValue(
  value: number | null | undefined,
  unit: string,
  fractionDigits?: number,
): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const text =
    fractionDigits === undefined ? String(value) : value.toFixed(fractionDigits);
  return `${text}${unit}`;
}

export function formatAirCirculation(value: boolean | null | undefined): string {
  if (value == null) return "—";
  return value ? "Yes" : "No";
}

// ─── RA-9123 — the report readers' view of the stored reading ────────────────
//
// The report code (PDF, JSON, Excel, verification checklist) is typed with
// Celsius names (ambientTemperatureCelsius, humidityPercent, dewPointCelsius),
// but the database stores ambientTemperature, humidityLevel and dewPoint, and
// the relation is an ARRAY (EnvironmentalData[], RA-1383). The report route cast
// the Prisma result straight to the report type, so every reader saw `undefined`
// and the PDF printed "undefined°C" and "undefined%". This is the one place that
// knows both name sets. The route calls it once; every report reader then reads
// the mapped value and no reader repeats a database field name.

/** A stored EnvironmentalData row as Prisma returns it (Dates, nullable fields). */
export interface StoredEnvironmentalRow {
  id?: string;
  ambientTemperature?: number | null;
  humidityLevel?: number | null;
  dewPoint?: number | null;
  airCirculation?: boolean | null;
  recordedAt?: Date | string | null;
  createdAt?: Date | string | null;
}

/** What the report readers consume. A value that was not saved is null. */
export interface ReportEnvironmentalData {
  ambientTemperatureCelsius: number | null;
  humidityPercent: number | null;
  dewPointCelsius: number | null;
  airCirculation: boolean | null;
}

function isoOrNull(value: Date | string | null | undefined): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  return value ?? null;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function toReading(row: StoredEnvironmentalRow): EnvironmentalReading {
  return {
    id: row.id,
    ambientTemperature: finiteOrNull(row.ambientTemperature),
    humidityLevel: finiteOrNull(row.humidityLevel),
    dewPoint: finiteOrNull(row.dewPoint),
    airCirculation: row.airCirculation ?? null,
    recordedAt: isoOrNull(row.recordedAt),
    createdAt: isoOrNull(row.createdAt),
  };
}

/**
 * The most recent stored reading in the shape the report readers use, or null
 * when nothing usable was saved (no rows, or only rows with no measured value).
 */
export function toNirEnvironmentalData(
  value: StoredEnvironmentalRow | StoredEnvironmentalRow[] | null | undefined,
): ReportEnvironmentalData | null {
  const rows = value == null ? [] : Array.isArray(value) ? value : [value];
  // A row with no measured value is not a reading: it must not hide an older
  // row that has one.
  const measured = rows
    .map(toReading)
    .filter(
      (r) =>
        r.ambientTemperature != null ||
        r.humidityLevel != null ||
        r.dewPoint != null,
    );
  const latest = latestEnvironmentalReading(measured);
  if (!latest) return null;
  return {
    ambientTemperatureCelsius: latest.ambientTemperature,
    humidityPercent: latest.humidityLevel,
    dewPointCelsius: latest.dewPoint,
    airCirculation: latest.airCirculation,
  };
}

/** Report wording for a reading that was never saved. */
export const NOT_RECORDED = "Not recorded";

/** A value with its unit, or "Not recorded" with no unit when it was not saved. */
export function formatReportReading(
  value: number | null | undefined,
  unit: string,
): string {
  if (value == null || !Number.isFinite(value)) return NOT_RECORDED;
  return `${value}${unit}`;
}

/** Value and unit cells for a spreadsheet row: no bare unit beside a missing value. */
export function reportReadingCells(
  value: number | null | undefined,
  unit: string,
): { value: number | string; unit: string } {
  if (value == null || !Number.isFinite(value)) {
    return { value: NOT_RECORDED, unit: "" };
  }
  return { value, unit };
}
