import { judgeDrying, signOffRecord } from "@/lib/drying-goal/evidence";

/** A moisture reading at its goal, with every field the guards select. */
export const dryingRow = (over: Record<string, unknown>) => ({
  location: "Hall",
  surfaceType: "timber",
  depth: "Surface",
  affectedArea: null,
  sketchRoomId: null,
  mapX: null,
  mapY: null,
  moistureLevel: 10,
  unit: "%MC",
  isBaseline: false,
  isMonitoringPoint: false,
  invalidatedAt: null,
  recordedAt: new Date("2026-12-01T00:00:00Z"),
  createdAt: new Date("2026-12-01T00:00:00Z"),
  ...over,
});

/** A stand-in database for a job whose drying is signed off on its readings. */
export function signedDrying(rows = [
  dryingRow({ id: "b", isBaseline: true }),
  dryingRow({ id: "m", isMonitoringPoint: true }),
]) {
  return {
    dryingGoalRecord: {
      findFirst: async () => ({
        id: "g_1",
        goalAchieved: true,
        signedOffBy: "u_senior",
        signedOffAt: new Date(),
        finalReadingsSnapshot: signOffRecord(
          judgeDrying({ rows: rows as never, sharedRoomNames: [] }, undefined),
        ),
      }),
    },
    moistureReading: { findMany: async (): Promise<unknown[]> => rows },
    sketchRoom: { findMany: async () => [] },
    moisturePoint: { findMany: async () => [] },
    siteVisit: { findFirst: async () => null },
  };
}
