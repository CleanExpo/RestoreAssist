import { describe, expect, it } from "vitest";
import type { DryingReading } from "@/lib/drying-goal/evidence";
import { classifyInspection, classifyWaterDamage } from "@/lib/nir-classification-engine";
import { determineScopeItems } from "@/lib/nir-scope-determination";
import { buildScopeUserMessage } from "@/lib/scope-narrative-prompts";
import { currentReadings, wettestPerSurface } from "../current-readings";
import { averagesText, groupFigures } from "../scale-averages";
import { isMoistureContentUnit } from "../units";

let minute = 0;
/** Each reading is newer than the one before it. */
const reading = (over: Partial<DryingReading> = {}): DryingReading => ({
  id: `r${++minute}`,
  location: "Hall",
  surfaceType: "timber",
  depth: "Surface",
  affectedArea: null,
  sketchRoomId: null,
  sketchRoom: null,
  mapX: null,
  mapY: null,
  moistureLevel: 10,
  unit: null,
  isBaseline: false,
  isMonitoringPoint: true,
  invalidatedAt: null,
  recordedAt: new Date(minute * 60_000),
  createdAt: new Date(minute * 60_000),
  ...over,
});

describe("RA-8804: work and class from more than one material or meter scale", () => {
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
    const points = currentReadings([
      reading({ surfaceType: "Carpet", moistureLevel: 40 }),
      reading({ surfaceType: "Drywall", moistureLevel: 30 }),
      reading({ surfaceType: "Drywall", location: "Hall 2", moistureLevel: 22 }),
      // None of these is the job's own wet material now.
      reading({ surfaceType: "Drywall", location: "Study", moistureLevel: 60, isBaseline: true, isMonitoringPoint: false }),
      reading({ surfaceType: "Drywall", location: "Den", moistureLevel: 61, invalidatedAt: new Date() }),
      reading({ surfaceType: "Drywall", location: "Den", moistureLevel: 90, unit: "RH" }),
      reading({ surfaceType: "Timber", moistureLevel: 50 }),
      reading({ surfaceType: "Timber", moistureLevel: 20 }),
    ]);
    expect(new Map(wettestPerSurface(points).map((r) => [r.surfaceType, r.moistureLevel]))).toEqual(
      new Map([["Carpet", 40], ["Drywall", 30], ["Timber", 20]]),
    );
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

  it("humidity never raises the class that is saved", () => {
    const wall = (moistureLevel: number, unit: string | null) => ({
      location: "Lounge", surfaceType: "carpet", moistureLevel, depth: "Surface", unit,
    });
    const classOf = (moistureReadings: ReturnType<typeof wall>[]) =>
      classifyInspection({
        affectedAreas: [{ roomZoneId: "Lounge", areaSqm: 5, waterSource: "Clean Water", timeSinceLoss: null }],
        moistureReadings,
        environmentalData: null,
      }).class;
    expect(classOf([wall(5, null)])).toBe("1");
    expect(classOf([wall(5, null), wall(85, "RH")])).toBe("1");
  });

  it("a unit typed with a space is still moisture", () => {
    expect(isMoistureContentUnit("% MC")).toBe(true);
    expect(isMoistureContentUnit("RH")).toBe(false);
  });

  it("the scope's prompt never calls a reading it can't compare dry", () => {
    const text = buildScopeUserMessage({
      propertyAddress: "1 Test St",
      inspectionDate: null,
      damageCategory: "CAT_1",
      damageClass: "CLASS_2",
      lossSourceIdentified: true,
      affectedAreaM2: 12,
      equipment: [],
      totalEstimatedAmps: 0,
      moistureReadings: [
        { location: "Hall", surfaceType: "timber", reading: "14% WME", goal: null, status: "NOT COMPARED" },
        {
          location: "Den", surfaceType: "timber", reading: "10% MC",
          goal: { text: "≤12% MC", basis: "reference" }, status: "AT GOAL",
        },
      ],
    });
    expect(text).toContain("Hall (timber): 14% WME [needs a matching reference reading] NOT COMPARED");
    expect(text).toContain("goal ≤12% MC, reference reading from unaffected like material] AT GOAL");
    expect(text).toContain("0 ABOVE GOAL · 1 AT GOAL · 1 NOT COMPARED");
    expect(text).toContain("do not treat them as dry");
  });
});
