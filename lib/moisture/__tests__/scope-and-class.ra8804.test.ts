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
    const { justification } = classifyInspection({
      affectedAreas: ["Hall", "Den"].map((roomZoneId) => ({
        roomZoneId, areaSqm: 5, waterSource: "Clean Water", timeSinceLoss: null,
      })),
      moistureReadings: [{ location: "Hall", surfaceType: "carpet", moistureLevel: 9, depth: "Surface", unit: "PERCENT_MC" }],
      environmentalData: null,
    });
    const [hall, den] = justification.split(" | ");
    expect(hall).toContain("Avg moisture 9.0% MC");
    expect(den).toContain("Avg moisture not measured");
    expect(den).not.toContain("0.0%");
  });

  it("a contaminated room doesn't condemn a clean room's dry materials", () => {
    const rooms = (hall?: string) =>
      determineScopeItems({
        category: "3", class: "2", waterSource: "Black Water",
        affectedAreas: [
          { roomZoneId: "Bath", affectedSquareFootage: 10, category: "3", materials: [{ surfaceType: "Carpet", moistureLevel: 1 }] },
          {
            roomZoneId: "Hall", affectedSquareFootage: 30, category: hall,
            materials: [{ surfaceType: "Timber", moistureLevel: 2 }, { surfaceType: "Carpet", moistureLevel: 1 }],
          },
        ],
      }).find((i) => i.itemType === "remove_carpet")?.quantity;
    expect(rooms("1")).toBe(10);
    expect(rooms("2")).toBe(40);
    // An area that names no category takes the job's.
    expect(rooms(undefined)).toBe(40);
  });

  it("an area's own material counts when its list holds none", () => {
    for (const materials of [[], ["Carpet"], "Carpet", undefined]) {
      const items = determineScopeItems({
        category: "1", class: "2", waterSource: "Clean Water",
        affectedAreas: [{ roomZoneId: "Hall", affectedSquareFootage: 10, surfaceType: "Carpet", moistureLevel: 40, materials: materials as never }],
      });
      expect(items.find((i) => i.itemType === "remove_carpet")?.quantity, String(materials)).toBe(10);
    }
  });

  it("lists removal that still needs confirming on its own line, in words the client's copy shows", () => {
    const material = (over: object) => [{ surfaceType: "Carpet", moistureLevel: 28, atGoal: false, unconfirmed: false, ...over }];
    const items = determineScopeItems({
      category: "1", class: "2", waterSource: "Clean Water",
      affectedAreas: [
        { roomZoneId: "Hall", affectedSquareFootage: 10, materials: material({ unconfirmed: true }) },
        { roomZoneId: "Study", affectedSquareFootage: 4, materials: material({}) },
        { roomZoneId: "Den", affectedSquareFootage: 6, materials: material({ unconfirmed: true }) },
      ],
    }).filter((i) => i.itemType === "remove_carpet");
    expect(items.map((i) => [i.description, i.quantity])).toEqual([
      ["Remove Affected Carpet", 4],
      ["Remove Affected Carpet only if another reading confirms it needs removing: Hall", 10],
      ["Remove Affected Carpet only if another reading confirms it needs removing: Den", 6],
    ]);
    expect(items[1].description).not.toMatch(/IICRC|S500/);
  });

  it("goes by the job's category when an area's own isn't one", () => {
    const dryCarpet = (category: string) =>
      determineScopeItems({
        category: "3", class: "2", waterSource: "Black Water",
        affectedAreas: [{ roomZoneId: "Hall", affectedSquareFootage: 10, category, materials: [{ surfaceType: "Carpet", moistureLevel: 2 }] }],
      }).some((i) => i.itemType === "remove_carpet");
    for (const category of ["12", "31", "class 1 category 3", "", "CAT_3", "Category 2", "3"]) expect(dryCarpet(category), category).toBe(true);
    for (const category of ["1", "CAT_1", "category 1"]) expect(dryCarpet(category), category).toBe(false);
  });

  it("a material with no reading of its own goes by the area's, whatever else was measured", () => {
    const items = determineScopeItems({
      category: "1", class: "2", waterSource: "Clean Water",
      affectedAreas: [{
        roomZoneId: "Hall", affectedSquareFootage: 10, surfaceType: "Carpet", moistureLevel: 50,
        materials: [{ surfaceType: "Timber", moistureLevel: 2 }, { surfaceType: "Carpet" }] as never,
      }],
    });
    expect(items.some((i) => i.itemType === "remove_carpet")).toBe(true);
  });

  const carpetRemoval = (rows: DryingReading[], sharedRoomNames: string[] = []) =>
    determineScopeItems({
      category: "1", class: "2", waterSource: "Clean Water",
      affectedAreas: [{
        roomZoneId: "Hall", affectedSquareFootage: 10,
        materials: wettestPerSurface(currentReadings(rows, sharedRoomNames)),
      }],
    }).find((i) => i.itemType === "remove_carpet");

  it("a WME figure with no reference is scoped to be confirmed, and one at its goal isn't removed", () => {
    const wme = (over: Partial<DryingReading>) => reading({ surfaceType: "Carpet", unit: "WME", ...over });
    const unsure = carpetRemoval([wme({ moistureLevel: 28 })]);
    expect(unsure?.quantity).toBe(10);
    expect(unsure?.description).toContain("only if another reading confirms it needs removing: Hall");

    const reference = wme({ location: "Study", moistureLevel: 30, isBaseline: true, isMonitoringPoint: false });
    expect(carpetRemoval([reference, wme({ moistureLevel: 28 })])).toBeUndefined();
    // A point at its goal never hides one of the same material that isn't.
    const wet = carpetRemoval([
      reference,
      wme({ moistureLevel: 28 }),
      reading({ surfaceType: "Carpet", location: "Hall window", moistureLevel: 22, unit: "PERCENT_MC" }),
    ]);
    expect(wet?.quantity).toBe(10);
    expect(wet?.justification).not.toContain("Confirm");
  });

  it("a reading whose scale nobody recorded is confirmed first, and a material the guide doesn't name still goes by its number", () => {
    const mixed = carpetRemoval([
      reading({ surfaceType: "Carpet", moistureLevel: 28, unit: null }),
      reading({ surfaceType: "Timber", location: "Study", moistureLevel: 9, unit: "PERCENT_MC" }),
    ]);
    expect(mixed?.justification).toContain("Confirm before removing it: ");
    for (const unit of ["PERCENT_MC", null]) {
      const named = carpetRemoval([reading({ surfaceType: "Wool carpet", moistureLevel: 28, unit })]);
      expect(named?.quantity).toBe(10);
      expect(named?.justification).not.toContain("Confirm");
    }
  });

  it("asks for confirmation in a room nobody has measured the size of", () => {
    const item = determineScopeItems({
      category: "1", class: "2", waterSource: "Clean Water",
      affectedAreas: [{ roomZoneId: "Hall", affectedSquareFootage: 0, materials: [{ surfaceType: "Carpet", moistureLevel: 28, unconfirmed: true }] }],
    }).find((i) => i.itemType === "remove_carpet");
    expect(item?.description).toMatch(/confirms it needs removing: Hall$/);
  });

  it("knows plasterboard by its trade names, wherever it is, and not a floor product called by one", () => {
    const removed = (surfaceType: unknown) =>
      determineScopeItems({
        category: "1", class: "2", waterSource: "Clean Water",
        affectedAreas: [{ roomZoneId: "Hall", affectedSquareFootage: 10, surfaceType: surfaceType as string, moistureLevel: 40 }],
      }).some((i) => i.itemType === "demolish_drywall");
    for (const name of ["10mmGyprock", "wall_gypsum", "GIB", "Plasterboard", "sheetrock", "Gypsum plasterboard over concrete", "Gypsum wallboard at floor level", "Gypsum board (floor to ceiling)", "Gypsum board - floor 1", "Gypsum board - concrete behind", "Gypsum ceiling - ground floor"]) {
      expect(removed(name), name).toBe(true);
    }
    for (const name of ["Gypcrete", "Gyp board", "Gyp board subfloor", "Laundry - wall tiles", "Laundry: wall (concrete)", "Timber", 7, null]) expect(removed(name), String(name)).toBe(false);
  });

  it("a list of names with no readings doesn't hide the area's own wet material", () => {
    const carpetFor = (materials: unknown) =>
      determineScopeItems({
        category: "1", class: "2", waterSource: "Clean Water",
        affectedAreas: [{ roomZoneId: "Hall", affectedSquareFootage: 10, surfaceType: "Carpet", moistureLevel: 40, materials: materials as never }],
      }).find((i) => i.itemType === "remove_carpet")?.quantity;
    expect(carpetFor([{ surfaceType: " ", moistureLevel: 1 }])).toBe(10);
    expect(carpetFor([{ surfaceType: "Carpet" }])).toBe(10);
  });

  it("reads a category however it was typed", () => {
    const quantity = (category: string) =>
      determineScopeItems({
        category: "1", class: "2", waterSource: "Clean Water",
        affectedAreas: [{ roomZoneId: "Bath", affectedSquareFootage: 10, category, materials: [{ surfaceType: "Carpet", moistureLevel: 1 }] }],
      }).find((i) => i.itemType === "remove_carpet")?.quantity;
    expect(quantity("Category 3")).toBe(10);
    expect(quantity("unknown")).toBeUndefined();
  });

  it("a dry reading in one of two rooms called Hall doesn't clear the other", () => {
    const rows = () => [
      reading({ surfaceType: "Carpet", moistureLevel: 40, unit: "PERCENT_MC" }),
      reading({ surfaceType: "Carpet", moistureLevel: 1, unit: "PERCENT_MC" }),
    ];
    // Nor does it prove the carpet still has to go: the later reading may be of the same hall.
    const unclear = carpetRemoval(rows(), ["hall"]);
    expect(unclear?.quantity).toBe(10);
    expect(unclear?.description).toContain("only if another reading confirms");
    const [wet, dry] = rows();
    for (const over of [{ location: "Hall window" }, { affectedArea: "Front" }, { depth: "Subfloor" }, { moistureLevel: 41 }]) {
      const clear = carpetRemoval([{ ...wet, affectedArea: "Back" }, { ...dry, ...over }], ["hall"]);
      expect(clear?.description, JSON.stringify(over)).toBe("Remove Affected Carpet");
    }
    expect(carpetRemoval(rows())).toBeUndefined();
  });

  it("two names for one material are the same material when a later reading may have replaced a wet one", () => {
    const wall = (first: string, second: string) =>
      determineScopeItems({
        category: "1", class: "2", waterSource: "Clean Water",
        affectedAreas: [{
          roomZoneId: "Hall", affectedSquareFootage: 10,
          materials: wettestPerSurface(currentReadings([
            reading({ surfaceType: first, moistureLevel: 35, unit: null, recordedAt: new Date(60_000) }),
            reading({ surfaceType: second, moistureLevel: 1, unit: null, recordedAt: new Date(120_000) }),
          ], ["hall"])),
        }],
      }).find((i) => i.itemType === "demolish_drywall")?.description;
    const names = ["Plasterboard", "Plasterboard / Drywall"];
    for (const [first, second] of [names, [...names].reverse()]) {
      expect(wall(first, second), first).toContain("only if another reading confirms it needs removing");
      expect(wall(first, "Timber"), first).toBe("Demolish Affected Drywall");
    }
  });

  it("humidity, references and withdrawn readings never decide the class, whoever asks", () => {
    const carpet = (moistureLevel: number, over = {}) => ({ surfaceType: "carpet", moistureLevel, depth: "Surface", unit: "PERCENT_MC", ...over });
    const classOf = (extra: object[]) =>
      classifyWaterDamage({
        waterSource: "Clean Water", affectedSquareFootage: 50, environmentalData: null,
        moistureReadings: [carpet(5), carpet(5), ...(extra as ReturnType<typeof carpet>[])],
      }).class;
    expect(classOf([carpet(30)])).toBe("1");
    expect(classOf([carpet(60)])).toBe("2");
    for (const over of [{ unit: "RH" }, { isBaseline: true }, { invalidatedAt: new Date() }]) {
      expect(classOf([carpet(60, over)]), JSON.stringify(over)).toBe("1");
    }
  });

  it("a withdrawn reading never decides a job's class, and isn't saved as its evidence", () => {
    const classOf = (over: object) =>
      classifyInspection({
        affectedAreas: [{ roomZoneId: "Hall", areaSqm: 5, waterSource: "Clean Water" }],
        moistureReadings: [{ location: "Hall", surfaceType: "carpet", moistureLevel: 60, depth: "Surface", unit: "PERCENT_MC", ...over }],
        environmentalData: null,
      }).areas[0].input.moistureReadings;
    expect(classOf({})).toHaveLength(1);
    expect(classOf({ invalidatedAt: new Date() })).toHaveLength(0);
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
    ], []);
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
    expect(text).toContain("Hall (timber): 14% WME [no reference on the same meter scale to compare it with] NOT COMPARED");
    expect(text).toContain("Do not attribute these moisture goal numbers to any standard");
    expect(text).toContain("goal ≤12% MC, reference reading from unaffected like material] AT GOAL");
    expect(text).toContain("0 ABOVE GOAL · 1 AT GOAL · 1 NOT COMPARED");
    expect(text).toContain("do not treat them as dry");
  });
});
