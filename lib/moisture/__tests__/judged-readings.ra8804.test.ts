import { describe, expect, it } from "vitest";
import {
  currentReadings,
  judgeReadings,
  judgeScreenReadings,
  printedReading,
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
      reference(10, "PERCENT_MC"),
      reading({ ...pin, moistureLevel: 30 }),
      reading({ ...pin, unit: null, moistureLevel: 15, recordedAt: "2026-12-22T00:00:00Z" }),
      reading({ mapX: 0.8, mapY: 0.5, moistureLevel: 15 }),
    ]);
    expect(printedReading(readings[3])).toMatchObject({ readingText: "15% WME (scale assumed)", status: "WITHIN GOAL" });
    // The far pin takes the stricter of the two goals it could have.
    expect(readings[4].goal?.target).toBe(10);
    expect(readings[4].status).toBe("drying");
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
