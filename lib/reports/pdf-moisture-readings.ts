/**
 * Build PDF Section 4 rows from relational MoistureReading rows (P2 / V1 P1-4).
 */
import { meterScale } from "@/lib/moisture/units";

export type RelationalMoistureReading = {
  location: string;
  surfaceType: string;
  moistureLevel: number;
  /** RA-8508: required so an RH reading can never become an MC reference. */
  unit: string | null;
  isBaseline?: boolean;
  isMonitoringPoint?: boolean;
  recordedAt?: Date | null;
  createdAt?: Date | null;
  depth?: string | null;
  /** Required: load withdrawn readings too. They are never shown, but the scale they named still counts. */
  invalidatedAt: Date | null;
};

export function relationalMoistureToPdfRows(
  readings: RelationalMoistureReading[],
): Array<Record<string, unknown>> {
  const jobNamesScale = readings.some((r) => meterScale(r.unit) !== null);
  return readings.filter((r) => !r.invalidatedAt).map((r) => ({
    jobNamesScale,
    location: r.location,
    material: r.surfaceType,
    moistureLevel: r.moistureLevel,
    surfaceType: r.surfaceType,
    unit: r.unit,
    isBaseline: r.isBaseline,
    isMonitoringPoint: r.isMonitoringPoint,
    date: (r.recordedAt ?? r.createdAt)?.toISOString?.() ?? null,
    role: r.isBaseline
      ? "Baseline"
      : r.isMonitoringPoint
        ? "Monitoring"
        : "Affected",
  }));
}
