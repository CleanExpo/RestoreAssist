import { describe, it, expect } from "vitest";
import { latestMonitoringReadingsForDryingGoal } from "../latest-monitoring-readings";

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

  it("keeps two permanent points with the same location and material apart", () => {
    // A newer dry reading on one point must not hide a wet one on the other.
    const result = latestMonitoringReadingsForDryingGoal([
      { id: "wet", pointId: "p1", location: "Hallway", surfaceType: "drywall", moistureLevel: 30, invalidatedAt: null, isBaseline: false, createdAt: "2026-01-01T00:00:00Z" },
      { id: "dry", pointId: "p2", location: "Hallway", surfaceType: "drywall", moistureLevel: 10, invalidatedAt: null, isBaseline: false, createdAt: "2026-01-02T00:00:00Z" },
    ]);
    expect(result.map((r) => r.id).sort()).toEqual(["dry", "wet"]);
  });

  it("still takes the newest reading on one permanent point", () => {
    const result = latestMonitoringReadingsForDryingGoal([
      { id: "old", pointId: "p1", location: "Hallway", surfaceType: "drywall", moistureLevel: 30, invalidatedAt: null, isBaseline: false, createdAt: "2026-01-01T00:00:00Z" },
      { id: "new", pointId: "p1", location: "Hallway · north wall", surfaceType: "drywall", moistureLevel: 18, invalidatedAt: null, isBaseline: false, createdAt: "2026-01-02T00:00:00Z" },
    ]);
    expect(result.map((r) => r.id)).toEqual(["new"]);
  });
});
