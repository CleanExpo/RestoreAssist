import { describe, it, expect } from "vitest";
import { relationalMoistureToPdfRows } from "../pdf-moisture-readings";

describe("relationalMoistureToPdfRows", () => {
  it("maps baseline and monitoring flags for PDF section 4", () => {
    const rows = relationalMoistureToPdfRows([
      {
        location: "Hall",
        surfaceType: "drywall",
        moistureLevel: 8,
        isBaseline: true,
        recordedAt: new Date("2026-01-01T00:00:00Z"),
      },
      {
        location: "Bath",
        surfaceType: "drywall",
        moistureLevel: 14,
        isMonitoringPoint: true,
        recordedAt: new Date("2026-01-02T00:00:00Z"),
      },
    ]);
    expect(rows[0].role).toBe("Baseline");
    expect(rows[1].role).toBe("Monitoring");
  });
});

describe("a manual revisit is judged on its point's meter scale, as the sign-off judges it", () => {
  const row = { location: "Hall", surfaceType: "timber", depth: "Surface", sketchRoomId: null, mapX: null, mapY: null, isBaseline: false, createdAt: null };
  const day = (n: number) => new Date(Date.UTC(2026, 11, n));
  const printed = (referenceUnit: string | null) =>
    relationalMoistureToPdfRows([
      { ...row, id: "a", moistureLevel: 23, unit: "WME", recordedAt: day(1) },
      { ...row, id: "b", moistureLevel: 15, unit: null, recordedAt: day(2) },
      { ...row, id: "c", moistureLevel: 18, unit: referenceUnit, isBaseline: true, recordedAt: day(1) },
      { ...row, id: "d", moistureLevel: 60, unit: "RH", recordedAt: day(1) },
    ]).map((r) => [r.unit, r.readingText, r.goalText, r.status]);

  it("with a reference on that scale it is within goal, and says the scale was assumed", () => {
    expect(printed("WME")).toEqual([
      ["WME", "23% WME", "≤18% WME", "MONITORING"],
      ["WME", "15% WME (scale assumed)", "≤18% WME", "WITHIN GOAL"],
      ["WME", "18% WME", "—", "REFERENCE"],
      ["RH", "60% RH", "—", "—"],
    ]);
  });

  it("with a reference that names no scale it never passes", () => {
    const rows = printed(null);
    expect(rows[1]).toEqual(["WME", "15% WME (scale assumed)", "Needs a matching reference", "NOT COMPARED"]);
  });
});
