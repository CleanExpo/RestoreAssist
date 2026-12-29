import { describe, expect, it } from "vitest";
import { forecastPoint } from "@/lib/drying/forecast";
import { chartReferenceLines } from "@/lib/iicrc-dry-standards";
import {
  currentReadings,
  judgeReadings,
  judgeScreenReadings,
  printedReading,
  readingsAsPinned,
  verdictText,
  wettestNow,
} from "../judged-readings";

let nextId = 0;
const reading = (over: Record<string, unknown> = {}) => ({
  id: `r${nextId++}`,
  location: "Lounge",
  surfaceType: "timber",
  depth: "Surface",
  sketchRoomId: null as string | null,
  mapX: null as number | null,
  mapY: null as number | null,
  moistureLevel: 15,
  unit: null as string | null,
  isBaseline: false,
  invalidatedAt: null as string | null,
  recordedAt: "2026-12-20T00:00:00Z",
  ...over,
});
const reference = (moistureLevel: number, unit: string | null = null) =>
  reading({ location: "Study", moistureLevel, unit, isBaseline: true });

describe("judgeReadings", () => {
  it("says what each reading is, and judges only moisture that still counts", () => {
    const { readings } = judgeReadings([
      reference(12),
      reading({ invalidatedAt: "2026-12-21T00:00:00Z" }),
      reading({ unit: "RH", moistureLevel: 80 }),
      reading({ moistureLevel: 10 }),
    ]);
    expect(readings.map((r) => [r.role, r.status])).toEqual([
      ["reference", null],
      ["withdrawn", null],
      ["environment", null],
      ["moisture", "dry"],
    ]);
    expect(readings.map((r) => printedReading(r))).toEqual([
      { readingText: "12%", goalText: "—", status: "REFERENCE" },
      { readingText: "15%", goalText: "—", status: "WITHDRAWN" },
      { readingText: "80% RH", goalText: "—", status: "—" },
      { readingText: "10%", goalText: "≤12%", status: "WITHIN GOAL" },
    ]);
  });

  it("the newest reading of each point is the current one", () => {
    const judged = judgeReadings([
      reading({ moistureLevel: 30 }),
      reading({ moistureLevel: 11, recordedAt: "2026-12-22T00:00:00Z" }),
      reading({ depth: "Deep", moistureLevel: 28 }),
    ]);
    expect(currentReadings(judged).map((r) => r.row.moistureLevel).sort()).toEqual([11, 28]);
    expect(wettestNow(judged, () => true)?.moistureLevel).toBe(28);
  });

  it("a scale is worked out from the same pin only, and says so", () => {
    const pin = { mapX: 0.1, mapY: 0.5, unit: "WME" };
    const { readings } = judgeReadings([
      reference(18, "WME"),
      reading({ ...pin, moistureLevel: 30 }),
      reading({ ...pin, unit: null, moistureLevel: 15, recordedAt: "2026-12-22T00:00:00Z" }),
      reading({ mapX: 0.8, mapY: 0.5, moistureLevel: 15 }),
    ]);
    expect(printedReading(readings[2])).toMatchObject({ readingText: "15% WME (scale assumed)", status: "WITHIN GOAL" });
    // Nothing says which scale the far pin was read on.
    expect(readings[3].status).toBe("unresolved");
  });

  it("no scale is worked out once a reference shows the job used both", () => {
    const pin = { mapX: 0.1, mapY: 0.5, unit: "WME" };
    const { readings, points } = judgeReadings([
      reference(18, "WME"),
      reference(10, "PERCENT_MC"),
      reading({ ...pin, moistureLevel: 30 }),
      reading({ ...pin, unit: null, moistureLevel: 15, recordedAt: "2026-12-22T00:00:00Z" }),
    ]);
    // Held to the stricter goal, and the wet reading still stands on its own scale.
    expect(readings[3]).toMatchObject({ status: "drying", goal: { target: 10 } });
    expect(points.map(([newest]) => newest.row.moistureLevel).sort()).toEqual([15, 30]);
  });

  it("two unplaced visits to a spot with two pins never clear each other", () => {
    const { points } = judgeReadings([
      reference(12, "WME"),
      reading({ mapX: 0.2, mapY: 0.2, moistureLevel: 11 }),
      reading({ mapX: 0.8, mapY: 0.8, moistureLevel: 10 }),
      reading({ moistureLevel: 35, recordedAt: "2026-12-22T00:00:00Z" }),
      reading({ moistureLevel: 8, recordedAt: "2026-12-23T00:00:00Z" }),
    ]);
    expect(points.map(([newest]) => newest.row.moistureLevel).sort((a, b) => a - b)).toEqual([8, 10, 11, 35]);
  });

  it("is not compared, never dry, when the reference is on the other scale", () => {
    const [, r] = judgeReadings([reference(18, "WME"), reading({ unit: "PERCENT_MC", moistureLevel: 5 })]).readings;
    expect(r.status).toBe("unresolved");
    expect(verdictText(r)).toBe("Can't compare (needs a matching reference)");
  });

  it("uses the goal stored for the job when there is no reference", () => {
    const [r] = judgeReadings([reading()], { timber: 12 }).readings;
    expect(r).toMatchObject({ goal: { target: 12, basis: "guide" }, status: "drying" });
  });

  it.each(["GIB board", "Gibboard", "Plaster", "Gyprock"])("%s is judged as plasterboard", (surfaceType) => {
    expect(judgeReadings([reading({ surfaceType, moistureLevel: 8 })]).readings[0].goal?.target).toBe(1.5);
  });

  it("judges a reading just added on screen, with nothing else recorded", () => {
    const [r] = judgeScreenReadings([{ id: "new", location: "Hall", surfaceType: "timber", moistureLevel: 30 }]).readings;
    expect(r).toMatchObject({ role: "moisture", status: "wet", current: true });
  });
});

describe("readingsAsPinned", () => {
  it("a form's map is judged on the pins it shows, before they are saved", () => {
    const rows = [reference(12), reading({ id: "a", moistureLevel: 10 }), reading({ id: "b", moistureLevel: 8 }), reading({ id: "c", moistureLevel: 9, mapX: 0.8, mapY: 0.5 })];
    const pins = [{ id: "a", x: 160, y: 300 }, { id: "b", x: 640, y: 300 }];
    const status = (points: typeof pins) =>
      judgeScreenReadings(readingsAsPinned(rows, points)).readings.slice(1).map((r) => r.status);
    expect(status([])).toEqual(["dry", "dry", "dry"]);
    // Two pins now, so nobody can say which the third reading was for.
    expect(status(pins)).toEqual(["dry", "dry", "unresolved"]);
  });
});

it("a reference stays a reference on a form's map", () => {
  const rows = [
    { ...reading({ id: "ref", location: "Study", moistureLevel: 12, unit: "WME", isBaseline: true }) },
    { ...reading({ id: "wet", moistureLevel: 15, unit: "WME" }) },
  ];
  const pinned = readingsAsPinned(rows, [{ id: "wet", x: 100, y: 100 }]);
  expect(judgeReadings(pinned).readings.map((r) => [r.role, r.status])).toEqual([["reference", null], ["moisture", "drying"]]);
});

describe("while the job's readings are being changed", () => {
  const rows = [reference(12), reading({ location: "Hall", moistureLevel: 30 }), reading({ location: "Den", moistureLevel: 9 })];

  it("nothing is called dry, and a wet reading still says so", () => {
    const { readings, points } = judgeScreenReadings(rows, undefined, false);
    expect(readings.map((r) => r.status)).toEqual([null, "wet", "unresolved"]);
    expect(points.flat().map((r) => r.status).sort()).toEqual(["unresolved", "wet"]);
    expect(verdictText(readings[2])).toBe("Not known until the latest readings are checked");
  });
});

it.each([35, 8])("a visit nobody can match to a pin is held to nothing, whatever it reads: %i", (moistureLevel) => {
  const loose = reading({ moistureLevel, unit: "WME", recordedAt: "2026-12-23T00:00:00Z" });
  const judged = judgeReadings([
    reference(12, "WME"),
    reading({ mapX: 0.2, mapY: 0.2, unit: "WME" }),
    reading({ mapX: 0.8, mapY: 0.8, unit: "WME" }),
    loose,
  ]);
  const found = judged.readings.find((r) => r.row.id === loose.id)!;
  expect(found).toMatchObject({ status: "unresolved", goal: { unplaced: true } });
  expect(chartReferenceLines([{ ...loose, unplaced: true }], judged.references)).toEqual([]);
  const conditions = { category: "Category 1", waterClass: "Class 2", roomVolumeM3: 50, dehumidifierCapacityLpd: 50 };
  expect(forecastPoint([found], conditions, new Date("2026-12-24T00:00:00Z"))).toBeNull();
});
