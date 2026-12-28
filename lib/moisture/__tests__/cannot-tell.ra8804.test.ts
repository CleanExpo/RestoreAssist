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
import { classifyWaterDamage } from "@/lib/nir-classification-engine";
import { determineScopeItems } from "@/lib/nir-scope-determination";
import { relationalDryingGoalRows } from "@/lib/reports/pdf-moisture-readings";
import { averagesText, groupFigures } from "../scale-averages";
import { judgeReadings, wettestPerSurface } from "../judged-readings";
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

  it("keeps the reference reading, whichever rows are printed", () => {
    const rows = dryingGoalTableRows([reading({ isBaseline: true, moistureLevel: 11 }), reading({})]);
    expect(rows).toMatchObject([{ material: "timber", target: 11, basis: "reference" }]);
  });
});

describe("work and class from more than one material or meter scale", () => {
  const scopeOf = (materials: Array<{ surfaceType: string; moistureLevel: number }>) =>
    determineScopeItems({
      category: "1",
      class: "2",
      waterSource: "Clean Water",
      affectedAreas: [{ roomZoneId: "Lounge", affectedSquareFootage: 20, materials }],
    } as Parameters<typeof determineScopeItems>[0]).map((item) => item.itemType);

  it("only the wet room's wall and carpet are taken out, by any name for them", () => {
    const area = (roomZoneId: string, affectedSquareFootage: number, wall: string, wallLevel: number, carpet: number) => ({
      roomZoneId, affectedSquareFootage, waterSource: "Clean Water",
      materials: [{ surfaceType: wall, moistureLevel: wallLevel }, { surfaceType: "Carpet", moistureLevel: carpet }],
    });
    const removed = (category: string, wall: string) =>
      determineScopeItems({
        category, class: "2", waterSource: "Clean Water",
        affectedAreas: [area("Hall", 10, wall, 30, 40), area("Den", 30, wall, 1, 1)],
      } as Parameters<typeof determineScopeItems>[0])
        .filter((i) => ["demolish_drywall", "remove_carpet"].includes(i.itemType))
        .map((i) => i.quantity);
    for (const wall of ["Drywall", "Dry wall", "Gyprock", "Plasterboard", "Sheetrock", "GIB board", "Gypsum"]) {
      expect(removed("1", wall), wall).toEqual([10, 10]);
    }
    // Contaminated water condemns every room it reached.
    expect(removed("3", "Drywall")).toEqual([40, 40]);
  });

  it("a room nobody measured has no average, rather than 0%", () => {
    expect(averagesText([])).toBe("not measured");
  });

  it("the %MC guide doesn't call a WME reading elevated", () => {
    expect(groupFigures([{ moistureLevel: 18, unit: "WME" }]).elevatedCount).toBe(0);
    expect(groupFigures([{ moistureLevel: 18, unit: "PERCENT_MC" }]).elevatedCount).toBe(1);
  });

  it("a room's wettest reading of each material is kept", () => {
    const judged = judgeReadings([
      reading({ surfaceType: "Carpet", moistureLevel: 40 }),
      reading({ surfaceType: "Drywall", moistureLevel: 30 }),
      reading({ surfaceType: "Drywall", location: "Hall 2", moistureLevel: 22 }),
    ]);
    expect(new Map(wettestPerSurface(judged, () => true).map((r) => [r.surfaceType, r.moistureLevel]))).toEqual(new Map([
      ["Carpet", 40],
      ["Drywall", 30],
    ]));
  });

  it("both wet materials in one room are scoped, each on its own level", () => {
    const both = scopeOf([{ surfaceType: "Carpet", moistureLevel: 40 }, { surfaceType: "Drywall", moistureLevel: 30 }]);
    const carpetOnly = scopeOf([{ surfaceType: "Carpet", moistureLevel: 40 }]);
    const drywallOnly = scopeOf([{ surfaceType: "Drywall", moistureLevel: 30 }]);
    expect(new Set(both)).toEqual(new Set([...carpetOnly, ...drywallOnly]));
    expect(both).toContain("remove_carpet");
    expect(both).toContain("demolish_drywall");
    // Wet carpet beside it doesn't condemn dry drywall.
    expect(scopeOf([{ surfaceType: "Carpet", moistureLevel: 40 }, { surfaceType: "Drywall", moistureLevel: 5 }])).toEqual(carpetOnly);
  });

  it("the wettest scale decides the class, not an average across scales", () => {
    const wall = (moistureLevel: number, unit: string) => ({ surfaceType: "carpet", moistureLevel, depth: "Surface", unit });
    const result = classifyWaterDamage({
      waterSource: "Clean Water",
      affectedSquareFootage: 50,
      moistureReadings: [wall(28, "WME"), wall(1, "PERCENT_MC"), wall(1, "PERCENT_MC")],
      environmentalData: null,
    });
    expect(result.class).toBe("2");
    expect(JSON.stringify(result)).toContain("28.0% WME and 1.0% MC");
  });
});
