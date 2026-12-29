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

it("a manual revisit is judged on its point's meter scale, as the sign-off judges it", () => {
  const row = { location: "Hall", surfaceType: "timber", depth: "Surface", recordedAt: null, createdAt: null };
  const rows = relationalMoistureToPdfRows([
    { ...row, moistureLevel: 23, unit: "WME" },
    { ...row, moistureLevel: 15, unit: null },
    { ...row, moistureLevel: 18, unit: null, isBaseline: true },
    { ...row, moistureLevel: 60, unit: "RH" },
  ]);
  expect(rows.map((r) => r.unit)).toEqual(["WME", "WME", null, "RH"]);
});
