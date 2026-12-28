import { describe, expect, it } from "vitest";
import { judgeReadings } from "@/lib/moisture/judged-readings";
import { forecastPoint } from "../forecast";

const DAY = 86_400_000;
const NOW = new Date("2026-12-28T00:00:00Z");
const conditions = {
  category: "Category 1",
  waterClass: "Class 2",
  roomVolumeM3: 25,
  dehumidifierCapacityLpd: 50,
};
const forecast = (surfaceType: string, visits: Array<[daysAgo: number, level: number]>, reference?: number) => {
  const row = {
    location: "Lounge",
    surfaceType,
    depth: "Surface",
    sketchRoomId: null,
    mapX: null,
    mapY: null,
    unit: null,
    isBaseline: false,
    invalidatedAt: null,
  };
  const rows = visits.map(([daysAgo, moistureLevel], i) => ({
    ...row,
    id: `r${i}`,
    moistureLevel,
    recordedAt: new Date(NOW.getTime() - daysAgo * DAY),
  }));
  const goal = { ...row, id: "ref", location: "Study", isBaseline: true, moistureLevel: reference ?? 0, recordedAt: NOW };
  const { points } = judgeReadings(reference === undefined ? rows : [...rows, goal]);
  return forecastPoint(points[0], conditions, NOW);
};

describe("forecastPoint", () => {
  it("aims at the point's own goal, under whatever name the material was typed", () => {
    // 8% drywall is wet against its 1.5% guide, so it can't be done today.
    expect(forecast("Drywall", [[0, 8]])!.dryOn!.getTime()).toBeGreaterThan(NOW.getTime());
    expect(forecast("Drywall", [[0, 8]])).toEqual(forecast("plasterboard", [[0, 8]]));
  });

  it("a lower reference means a later date", () => {
    const later = forecast("timber", [[0, 30]], 12)!.dryOn!;
    expect(later.getTime()).toBeGreaterThan(forecast("timber", [[0, 30]])!.dryOn!.getTime());
  });

  it("a point that stops drying falls behind, and so does one nobody reads", () => {
    expect(forecast("timber", [[5, 40], [0, 40]])!.behindBy).toBeGreaterThan(5);
    expect(forecast("timber", [[10, 40]])!.behindBy).toBeGreaterThan(5);
    expect(forecast("timber", [[1, 40]])!.behindBy).toBe(0);
  });
});
