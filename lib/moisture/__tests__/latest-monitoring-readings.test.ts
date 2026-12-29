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
    unit: null as string | null,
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

  it("a later visit never renumbers same-named points", () => {
    const down = row("1", { sketchRoomId: "down", moistureLevel: 35 });
    const up = row("2", { sketchRoomId: "up", moistureLevel: 5 });
    const before = pointNames([up, down]);
    const after = pointNames([row("3", { sketchRoomId: "down", moistureLevel: 29 }), up, down]);
    for (const id of ["1", "2"]) expect(after.get(id)).toBe(before.get(id));
    expect([after.get("1"), after.get("3")]).toEqual(["Hall, timber, Surface, point 1", "Hall, timber, Surface, point 1"]);
  });

  it("two points first read in one save keep their numbers after a revisit", () => {
    const together = new Date("2026-12-01T00:00:00Z");
    const wet = row("1", { sketchRoomId: "down", moistureLevel: 32, recordedAt: together });
    const dry = row("2", { sketchRoomId: "up", moistureLevel: 8, recordedAt: together });
    const before = pointNames([wet, dry]);
    const after = pointNames([wet, dry, row("3", { sketchRoomId: "up", moistureLevel: 9, recordedAt: new Date("2026-12-02T00:00:00Z") })]);
    expect(before.get("1")).not.toBe(before.get("2"));
    for (const id of ["1", "2"]) expect(after.get(id)).toBe(before.get(id));
    expect(after.get("3")).toBe(before.get("2"));
  });

  it("a reading never replaces one on another meter scale, and each has its own name", () => {
    const rows = [
      row("1", { unit: "WME", moistureLevel: 30 }),
      row("2", { unit: "PERCENT_MC" }),
      row("3", { unit: null }),
    ];
    // The last could be either scale, so it replaces neither.
    expect(latestMonitoringReadingsForDryingGoal(rows).map((r) => r.id)).toEqual(["1", "2", "3"]);
    expect(Object.fromEntries(pointNames(rows))).toEqual({
      1: "Hall, timber, Surface, WME",
      2: "Hall, timber, Surface, % MC",
      3: "Hall, timber, Surface",
    });
    // With one scale at the spot, a reading that names none belongs to it.
    expect(latestMonitoringReadingsForDryingGoal([rows[0], rows[2]]).map((r) => r.id)).toEqual(["3"]);
  });

  it("a place typed like another point's full name still gets its own name", () => {
    const names = pointNames([
      row("1"),
      row("2", { depth: "Deep" }),
      row("3", { location: "Hall, timber, Surface" }),
    ]);
    expect(new Set(names.values()).size).toBe(3);
  });

  it("text typed with a divider never joins two points", () => {
    const latest = latestMonitoringReadingsForDryingGoal([
      row("1", { location: "Hall|timber", surfaceType: "Surface", depth: "Deep", mapY: null, moistureLevel: 30 }),
      row("2", { location: "Hall", surfaceType: "timber", depth: "Surface|Deep", mapY: null }),
    ]);
    expect(latest.map((r) => r.id)).toEqual(["1", "2"]);
  });

  it("gives the same points whatever order the readings arrive in", () => {
    const at = (id: string, mapX: number, time: number, moistureLevel: number) =>
      row("0", { id, mapX, recordedAt: new Date(time), moistureLevel });
    const [a, b, c] = [at("a", 0.2, 1, 30), at("b", 0.24, 1, 30), at("c", 0.28, 1, 30)];
    const later = [at("d", 0.16, 2, 10), at("e", 0.24, 3, 10)];
    const latest = (first: Array<ReturnType<typeof row>>) =>
      latestMonitoringReadingsForDryingGoal([...first, ...later]).map((r) => r.id).sort();
    expect(latest([c, b, a])).toEqual(latest([a, c, b]));
  });

  it("a dry wall never stands in for a wet floor of the same material, but a respelling is the same surface", () => {
    const latest = (first: string, then: string) =>
      latestMonitoringReadingsForDryingGoal([
        row("1", { surfaceType: first, moistureLevel: 30 }),
        row("2", { surfaceType: then }),
      ]).map((r) => r.id);
    expect(latest("Timber floor", "Timber wall")).toEqual(["1", "2"]);
    expect(latest("Drywall", "Gyprock")).toEqual(["2"]);
  });
});
