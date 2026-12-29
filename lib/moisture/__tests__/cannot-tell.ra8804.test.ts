/**
 * RA-8804: where a reading can't be told wet from dry, nothing says it is dry.
 * One place for the rules the sign-off, reports, charts and forecast share.
 */
import { describe, expect, it } from "vitest";
import { ANZ_MATERIALS } from "@/lib/anz/materials";
import { forecastPoint } from "@/lib/drying/forecast";
import {
  chartSharedGuide,
  dryingGoalTableRows,
  evaluateDryingGoal,
  getDryStandard,
  guideMaterial,
  hasGuideValue,
  surfaceKey,
} from "@/lib/iicrc-dry-standards";
import { relationalDryingGoalRows } from "@/lib/reports/pdf-moisture-readings";
import { judgeReadings } from "../judged-readings";
import { latestMonitoringReadingsForDryingGoal } from "../latest-monitoring-readings";

let minute = 0;
/** Each reading is newer than the one before it. */
const reading = (over: Record<string, unknown> = {}) => ({
  id: `r${++minute}`,
  location: "Hall",
  surfaceType: "timber",
  depth: "Surface",
  sketchRoomId: null as string | null,
  mapX: null as number | null,
  mapY: null as number | null,
  moistureLevel: 10,
  unit: null as string | null,
  isBaseline: false,
  isMonitoringPoint: true,
  invalidatedAt: null as string | null,
  recordedAt: new Date(minute * 60_000),
  createdAt: new Date(minute * 60_000),
  ...over,
});
const latestLevels = (rows: ReturnType<typeof reading>[]) =>
  latestMonitoringReadingsForDryingGoal(rows).map((r) => r.moistureLevel).sort((a, b) => a - b);

describe("which point a visit belongs to", () => {
  it("a dry reading with no room link never clears a wet one in a linked room", () => {
    expect(latestLevels([
      reading({ sketchRoomId: "ground", moistureLevel: 30 }),
      reading({ moistureLevel: 9 }),
    ])).toEqual([9, 30]);
  });

  it("two rooms with one name stay apart", () => {
    expect(latestLevels([
      reading({ sketchRoomId: "ground", moistureLevel: 30 }),
      reading({ sketchRoomId: "first", moistureLevel: 9 }),
    ])).toEqual([9, 30]);
  });

  it("an unpinned visit that could be to either pin clears neither, on any scale", () => {
    const levels = latestLevels([
      reading({ mapX: 0.2, mapY: 0.5, moistureLevel: 30, unit: "WME" }),
      reading({ mapX: 0.8, mapY: 0.5, moistureLevel: 8, unit: "PERCENT_MC" }),
      reading({ moistureLevel: 9, unit: "WME" }),
    ]);
    expect(levels).toContain(30);
  });
});

describe("what the guide covers", () => {
  it.each(["Ceramic tile", "stone", "", "another floor"])("has nothing to say about %j", (name) => {
    expect(hasGuideValue(name)).toBe(false);
  });

  it.each(["Other", "other / unknown", "Drywall", "Weatherboards"])("covers %j", (name) => {
    expect(hasGuideValue(name)).toBe(true);
  });

  it.each([
    ["Lino", "vinyl"],
    ["Linoleum", "vinyl"],
    ["Sheetrock", "plasterboard"],
    ["Sheet rock", "plasterboard"],
  ])("%s is the same material as %s", (name, material) => {
    expect(surfaceKey(name)).toBe(surfaceKey(material));
    expect(guideMaterial(name)).toBe(material);
  });

  it("agrees with the sketch's own material list, by every name on it", () => {
    const wrong = ANZ_MATERIALS.flatMap((m) =>
      [m.name, ...(m.aliases ?? [])]
        .map((name) => ({ name, dry: hasGuideValue(name) ? getDryStandard(name).dryThreshold : null, expected: m.dryStandardMc }))
        // "Stud frame" names no material, so it has no guide of its own.
        .filter(({ name, dry, expected }) => dry !== expected && name !== "stud frame"),
    );
    expect(wrong).toEqual([]);
  });
});

describe("a reading with nothing to hold it to", () => {
  it.each([1, 15, 80])("ceramic tile at %i is neither passed nor failed", (moistureLevel) => {
    const result = evaluateDryingGoal([reading({ surfaceType: "Ceramic tile", moistureLevel })]);
    expect(result.failing).toEqual([]);
    expect(result.notCompared).toHaveLength(1);
    expect(result.snapshot[0]).toMatchObject({ target: null, targetBasis: null });
  });

  it("a stored catch-all goal applies only when Other was picked", () => {
    const compared = (surfaceType: string) =>
      evaluateDryingGoal([reading({ surfaceType })], { other: 15 }).notCompared.length === 0;
    expect(compared("Other")).toBe(true);
    expect(compared("Ceramic tile")).toBe(false);
  });

  it("gets no forecast, and a chart holding one draws no shared guide", () => {
    const tile = reading({ surfaceType: "Ceramic tile", moistureLevel: 40 });
    const conditions = { category: "Category 1", waterClass: "Class 2", roomVolumeM3: 25, dehumidifierCapacityLpd: 50 };
    expect(forecastPoint(judgeReadings([tile]).points[0], conditions, new Date(minute * 60_000))).toBeNull();
    const timber = reading({});
    expect(chartSharedGuide([timber], {})).not.toBeNull();
    expect(chartSharedGuide([timber, tile], {})).toBeNull();
  });
});

describe("the report's table of drying goals", () => {
  it("uses the job's stored goal, and names a material that has none", () => {
    const rows = relationalDryingGoalRows(
      [reading({}), reading({ surfaceType: "Ceramic tile" })],
      { timber: 13 },
    );
    expect(rows.map((r) => [r.material, r.target])).toEqual([
      ["timber", 13],
      [surfaceKey("Ceramic tile"), null],
    ]);
  });

  it("uses the scale worked out for a manual revisit, as its row does", () => {
    const door = { surfaceType: "timber door", unit: "WME" };
    const rows = relationalDryingGoalRows([
      reading({ location: "Study", moistureLevel: 12, unit: "WME", isBaseline: true }),
      reading({ ...door, moistureLevel: 23 }),
      reading({ ...door, moistureLevel: 15, unit: null }),
    ]);
    expect(rows).toMatchObject([
      { material: "timber", target: 12, scale: "WME" },
      { material: "timber door", target: 12, scale: "WME" },
    ]);
    expect(rows).toHaveLength(2);
  });

  it("prints no figure for readings nobody can place, and says why", () => {
    const rows = relationalDryingGoalRows(
      [[0.2, 8], [0.24, 30], [0.28, 8]].map(([mapX, moistureLevel]) => reading({ mapX, mapY: 0.5, moistureLevel, unit: "WME" })),
    );
    expect(rows).toMatchObject([{ target: null, needs: "Needs a clear place on the plan" }]);
  });

  it("prints no figure for a reference on an unknown scale", () => {
    const rows = relationalDryingGoalRows([
      reading({ surfaceType: "Ceramic tile", moistureLevel: 9, isBaseline: true }),
      reading({ unit: "WME" }),
      reading({ location: "Den", unit: "PERCENT_MC" }),
    ]);
    expect(rows.find((r) => r.material === "ceramic tile")).toMatchObject({ target: null });
  });

  it("keeps the reference reading, whichever rows are printed", () => {
    const rows = dryingGoalTableRows([reading({ isBaseline: true, moistureLevel: 11 }), reading({})]);
    expect(rows).toMatchObject([{ material: "timber", target: 11, basis: "reference" }]);
  });
});
