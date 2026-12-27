import { describe, it, expect } from "vitest";
import {
  countMonitoringPoints,
  latestMonitoringReadingsForDryingGoal,
  pointNames,
} from "../latest-monitoring-readings";

describe("latestMonitoringReadingsForDryingGoal", () => {
  it("drops baseline rows and keeps only the latest per location+surface", () => {
    const result = latestMonitoringReadingsForDryingGoal([
      {
        id: "1",
        location: "Bathroom",
        surfaceType: "drywall",
        moistureLevel: 28,
        isBaseline: false,
        createdAt: "2026-01-01T00:00:00Z",
      },
      {
        id: "2",
        location: "Bathroom",
        surfaceType: "drywall",
        moistureLevel: 14,
        isBaseline: false,
        createdAt: "2026-01-03T00:00:00Z",
      },
      {
        id: "3",
        location: "Hall",
        surfaceType: "drywall",
        moistureLevel: 8,
        isBaseline: true,
        createdAt: "2026-01-04T00:00:00Z",
      },
    ]);

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe("2");
    expect(result[0].moistureLevel).toBe(14);
  });

  it("excludes invalidated readings", () => {
    const result = latestMonitoringReadingsForDryingGoal([
      {
        id: "1",
        location: "Bathroom",
        surfaceType: "drywall",
        moistureLevel: 99,
        invalidatedAt: "2026-01-01T00:00:00Z",
        createdAt: "2026-01-01T00:00:00Z",
      },
      {
        id: "2",
        location: "Bathroom",
        surfaceType: "drywall",
        moistureLevel: 12,
        createdAt: "2026-01-02T00:00:00Z",
      },
    ]);
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe("2");
  });
});

describe("points and their names (RA-8804)", () => {
  const row = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    location: "Hall",
    surfaceType: "timber",
    depth: "Surface",
    sketchRoomId: null,
    mapX: null as number | null,
    mapY: 0.5 as number | null,
    moistureLevel: 10,
    isBaseline: false,
    isMonitoringPoint: false,
    invalidatedAt: null,
    recordedAt: new Date(Number(id) * 1000),
    ...over,
  });

  it("counts a marked unpinned visit apart from the pinned points around it", () => {
    const rows = [
      row("1", { mapX: 0.2, isMonitoringPoint: true }),
      row("2", { mapX: 0.8 }),
      row("3", { mapY: null, isMonitoringPoint: true }),
    ];
    expect(countMonitoringPoints(rows)).toBe(2);
  });

  it("gives every point its own name, and a repeat visit the same one", () => {
    const names = pointNames([
      row("1"),
      row("2", { depth: "Deep" }),
      row("3"),
      row("4", { location: "Bath", mapX: 0.2 }),
      row("5", { location: "Bath", mapX: 0.8 }),
      row("6", { location: "Den" }),
    ]);
    expect(Object.fromEntries(names)).toEqual({
      1: "Hall, timber, Surface",
      2: "Hall, timber, Deep",
      3: "Hall, timber, Surface",
      4: "Bath, timber, Surface, point 1",
      5: "Bath, timber, Surface, point 2",
      6: "Den",
    });
  });
});
