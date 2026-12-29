/**
 * Build PDF Section 4 rows from relational MoistureReading rows (P2 / V1 P1-4).
 */

import { dryingGoalTableRows, type DryingGoalTableRow } from "@/lib/iicrc-dry-standards";
import { judgeReadings, printedReading } from "@/lib/moisture/judged-readings";
import type { MoistureReadingRow } from "@/lib/moisture/latest-monitoring-readings";

/** Rows the query already limited to valid readings (invalidatedAt: null). */
export type RelationalMoistureReading = Omit<MoistureReadingRow, "invalidatedAt">;

/** Section 9's goals, from every reading rather than the rows that are printed. */
export const relationalDryingGoalRows = (
  readings: RelationalMoistureReading[],
  materialTargets?: unknown,
): DryingGoalTableRow[] =>
  dryingGoalTableRows(
    // As they were judged, so a scale worked out or a place in doubt counts here too.
    judgeReadings(
      readings.map((r) => ({ ...r, invalidatedAt: null })),
      materialTargets,
    ).readings.map(({ row }) => row),
    materialTargets,
  );

/** `materialTargets`: the goals stored for the job (DryingGoalRecord). */
export function relationalMoistureToPdfRows(
  readings: RelationalMoistureReading[],
  materialTargets?: unknown,
): Array<Record<string, unknown>> {
  // Judged as the sign-off judges them, so the two never disagree.
  const live = readings.map((r) => ({ ...r, invalidatedAt: null }));
  return judgeReadings(live, materialTargets).readings.map((judged) => {
    const { row, current } = judged;
    const taken = row.recordedAt ?? row.createdAt;
    return {
      location: row.location,
      material: row.surfaceType,
      moistureLevel: row.moistureLevel,
      surfaceType: row.surfaceType,
      unit: row.unit,
      isBaseline: row.isBaseline,
      current,
      isMonitoringPoint: row.isMonitoringPoint,
      date: taken ? new Date(taken).toISOString() : null,
      role: row.isBaseline ? "Baseline" : row.isMonitoringPoint ? "Monitoring" : "Affected",
      ...printedReading(judged),
    };
  });
}
