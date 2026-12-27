/**
 * Build PDF Section 4 rows from relational MoistureReading rows (P2 / V1 P1-4).
 */

import { withPointScales } from "@/lib/moisture/latest-monitoring-readings";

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
  sketchRoomId?: string | null;
};

export function relationalMoistureToPdfRows(
  readings: RelationalMoistureReading[],
): Array<Record<string, unknown>> {
  // Judged on the scale the sign-off uses, so the two never disagree.
  const live = readings.map((r) => ({ ...r, isBaseline: r.isBaseline ?? false, invalidatedAt: null }));
  return withPointScales(live).map((r, i) => ({
    location: r.location,
    material: r.surfaceType,
    moistureLevel: r.moistureLevel,
    surfaceType: r.surfaceType,
    unit: r.unit,
    isBaseline: readings[i].isBaseline,
    isMonitoringPoint: r.isMonitoringPoint,
    date: (r.recordedAt ?? r.createdAt)?.toISOString?.() ?? null,
    role: r.isBaseline
      ? "Baseline"
      : r.isMonitoringPoint
        ? "Monitoring"
        : "Affected",
  }));
}
