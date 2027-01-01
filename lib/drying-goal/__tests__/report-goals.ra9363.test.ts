/**
 * RA-9363: the report's moisture table uses the sign-off's rule for a goal, so a
 * client never reads "within goal" for a wall the sign-off wouldn't pass.
 */
import { describe, expect, it } from "vitest";
import { judgeDrying, type DryingReading } from "@/lib/drying-goal/evidence";
import { MOISTURE_GUIDE_VALUES, getDryStandard } from "@/lib/iicrc-dry-standards";
import { reportMoisture } from "@/lib/drying-goal/report-goals";

const GUIDE = getDryStandard("timber").dryThreshold;

const row = (over: Record<string, unknown>) => ({
  surfaceType: "timber",
  moistureLevel: 12,
  unit: "PERCENT_MC" as string | null,
  isBaseline: false,
  isMonitoringPoint: false,
  date: "2026-12-01T00:00:00.000Z",
  ...over,
});
const first = (...rows: Record<string, unknown>[]) => {
  const { goalText, status } = reportMoisture(rows).rows[0];
  return { goalText, status };
};

describe("RA-9363: one goal rule for the report and the sign-off", () => {
  it("gives no verdict on a reading whose scale nobody recorded once others name theirs", () => {
    expect(first(row({ unit: null }), row({ unit: "WME", surfaceType: "carpet" }))).toEqual({ goalText: "—", status: "—" });
    // Nobody named a scale on the whole job: the guide applies, as on older reports.
    expect(first(row({ unit: null })).status).toBe("WITHIN GOAL");
  });

  it("never lets a point being dried be its own reference", () => {
    const wet = row({ moistureLevel: 40, isBaseline: true, isMonitoringPoint: true });
    expect(first(wet)).toEqual({ goalText: `≤${GUIDE}%`, status: "ABOVE GOAL" });
    expect(reportMoisture([wet]).goals).toEqual([{ material: "timber", target: `≤${GUIDE}% MC`, basis: "guide" }]);
  });

  it("holds to the drier of two references taken at the same time, in either order", () => {
    const refs = [row({ isBaseline: true, moistureLevel: 20 }), row({ isBaseline: true, moistureLevel: 10 })];
    for (const pair of [refs, [...refs].reverse()]) {
      expect(first(row({ moistureLevel: 18 }), ...pair).goalText).toBe("≤10%");
      expect(first(row({ moistureLevel: 18 }), ...pair).status).not.toBe("WITHIN GOAL");
    }
  });

  it("knows a material by the guide's own label, whatever scale its reference is on", () => {
    const reference = row({ surfaceType: "Timber / Hardwood", isBaseline: true, moistureLevel: 30, unit: "WME" });
    expect(first(row({}), reference)).toEqual({ goalText: "—", status: "—" });
    expect(first(row({ unit: "WME", moistureLevel: 28 }), reference)).toEqual({ goalText: "≤30% WME", status: "WITHIN GOAL" });
  });

  it("holds the forms' own names for the guide's materials to the guide's value", () => {
    for (const [surfaceType, guide] of [["Drywall", "plasterboard"], ["drywall ", "plasterboard"], ["Particle Board", "particleboard"]]) {
      const { dryThreshold } = getDryStandard(guide);
      const point = row({ surfaceType, unit: null, moistureLevel: dryThreshold + 2 });
      expect(first(point).goalText, surfaceType).toBe(`≤${dryThreshold}%`);
      expect(first(point).status, surfaceType).not.toBe("WITHIN GOAL");
      // As in the sign-off, a reference saved under one name doesn't set the other's goal. Nor does the guide stand in for it.
      for (const moistureLevel of [1, 28, "bad"]) {
        const reference = (name: string) => row({ surfaceType: name, unit: null, isBaseline: true, moistureLevel });
        expect(first(point, reference(guide)), surfaceType).toEqual({ goalText: "—", status: "—" });
        expect(first(row({ surfaceType: guide, unit: null }), reference(surfaceType))).toEqual({ goalText: "—", status: "—" });
      }
      const old = row({ surfaceType: guide, unit: null, isBaseline: true, moistureLevel: 1 });
      const newer = row({ surfaceType, unit: null, isBaseline: true, moistureLevel: 28, date: "2026-12-09T00:00:00.000Z" });
      expect(first(row({ surfaceType: guide, unit: null, moistureLevel: 20 }), old, newer).goalText).toBe("≤1%");
    }
  });

  it("says a reference was recorded even when its figure can't be read", () => {
    const reference = row({ isBaseline: true, moistureLevel: "bad" });
    expect(reportMoisture([row({}), reference]).referenceRecorded).toBe(true);
    // The guide can't stand in for it, on either scale.
    expect(first(row({}), reference)).toEqual({ goalText: "—", status: "—" });
    expect(first(row({}), { ...reference, unit: "WME" })).toEqual({ goalText: "—", status: "—" });
    expect(first(row({}), { ...reference, surfaceType: "carpet" }).status).toBe("WITHIN GOAL");
    expect(reportMoisture([row({})]).referenceRecorded).toBe(false);
  });

  it("gives no verdict on a WME reading with no WME reference", () => {
    expect(first(row({ unit: "WME", moistureLevel: 5 }))).toEqual({ goalText: "—", status: "—" });
    expect(reportMoisture([row({ unit: "WME" })]).goals).toEqual([{ material: "timber", target: null, basis: null }]);
  });

  it("lists each material once for each meter scale, with the goal its rows use", () => {
    const rows = [
      row({ moistureLevel: 13 }),
      row({ unit: "WME", moistureLevel: 20 }),
      row({ isBaseline: true, moistureLevel: 11 }),
      row({ isBaseline: true, unit: "WME", moistureLevel: 17 }),
    ];
    const report = reportMoisture(rows);
    expect(report.goals.map((g) => g.target).sort()).toEqual(["≤11% MC", "≤17% WME"]);
    expect(report.rows.slice(0, 2).map((r) => r.goalText)).toEqual(["≤11%", "≤17% WME"]);
  });

  it("reads the names older reports saved a reading under", () => {
    for (const old of [{ material: "timber", value: "40" }, { materialType: "timber", reading: 40 }, { surfaceType: "timber", moisture: "40%" }]) {
      expect(first(old), JSON.stringify(old)).toEqual({ goalText: `≤${GUIDE}%`, status: "ABOVE GOAL" });
    }
    const newest = [
      { material: "timber", value: 9, isBaseline: true, readingDate: "2026-12-01" },
      { material: "timber", value: 15, isBaseline: true, readingDate: "2026-12-03" },
    ];
    expect(first({ material: "timber", value: 12 }, ...newest).goalText).toBe("≤15%");
  });

  it("keeps the general guide value for a material the guide doesn't name", () => {
    expect(first(row({ surfaceType: "hemp render", moistureLevel: 90 })).status).toBe("ABOVE GOAL");
  });

  it("holds every guide material to the goal printed beside it, by either name", () => {
    for (const g of MOISTURE_GUIDE_VALUES.filter(({ material }) => material !== "other")) {
      for (const surfaceType of [g.material, g.label]) {
        const at = (moistureLevel: number) => first(row({ surfaceType, moistureLevel }));
        expect(at(g.dryThreshold), surfaceType).toEqual({ goalText: `≤${g.dryThreshold}%`, status: "WITHIN GOAL" });
        expect(at(g.dryThreshold + 0.1).status, surfaceType).toBe("MONITORING");
        expect(at(g.wetThreshold + 0.1).status, surfaceType).toBe("ABOVE GOAL");
      }
    }
  });

  it("remembers a scale the job used, whatever became of the reading that named it", () => {
    const plain = row({ unit: null, moistureLevel: 10 });
    const none = { goalText: "—", status: "—" };
    expect(first(plain).status).toBe("WITHIN GOAL");
    expect(reportMoisture([plain], true).rows[0]).toMatchObject(none);
    for (const lost of [{ invalidatedAt: "2026-12-02" }, { moistureLevel: "" }, { moistureLevel: null }, { moistureLevel: -1 }]) {
      expect(first(plain, row({ unit: "WME", isBaseline: true, ...lost })), JSON.stringify(lost)).toEqual(none);
    }
    // A withdrawn reading is never a row or a goal.
    const withdrawn = reportMoisture([row({ moistureLevel: 14 }), row({ isBaseline: true, moistureLevel: 20, invalidatedAt: "2026-12-02" })]);
    expect(withdrawn.rows.map((r) => [r.moistureLevel, r.goalText])).toEqual([[14, `≤${GUIDE}%`]]);
  });

  it("says a reference was recorded even when it can't be used", () => {
    const unscaled = row({ unit: null, isBaseline: true });
    const notSet = [{ material: "timber", target: null, basis: null }];
    const report = reportMoisture([unscaled, row({ moistureLevel: 10 })]);
    expect([report.referenceRecorded, report.goals]).toEqual([true, notSet]);
    expect(reportMoisture([unscaled], true).goals).toEqual(notSet);
    expect(reportMoisture([row({}), row({ isBaseline: true, isMonitoringPoint: true })]).referenceRecorded).toBe(false);
    // Humidity sets no goal, whatever it was marked as.
    const humidity = reportMoisture([row({ unit: "RH", isBaseline: true })]);
    expect([humidity.rows[0].status, humidity.referenceRecorded]).toEqual(["—", false]);
  });

  it("reads a whole figure or nothing, and prints what was saved", () => {
    const read = (moistureLevel: unknown, unit: unknown = null) => {
      const [r] = reportMoisture([row({ moistureLevel, unit })]).rows;
      return r && [r.moistureLevel, r.readingText];
    };
    expect(read("11%")).toEqual([11, "11%"]);
    expect(read(" 11.5 % ")).toEqual([11.5, "11.5%"]);
    expect(read(".5%")).toEqual([0.5, "0.5%"]);
    expect(read(0)).toEqual([0, "0%"]);
    expect(read("1garbage")).toEqual([null, "1garbage"]);
    expect(read("9".repeat(400))?.[0]).toBeNull();
    expect([read(""), read(null)]).toEqual([undefined, undefined]);
    expect([read(20, "WME"), read(45, "CELSIUS"), read(60, "%RH"), read(25, 12)].map((r) => r?.[1])).toEqual(["20% WME", "45 CELSIUS", "60%RH", "25 12"]);
    for (const slip of [-1, "1garbage"]) expect(first(row({ moistureLevel: slip }))).toEqual({ goalText: "—", status: "—" });
    // A slip marked as the reference sets no goal, and the guide can't stand in for it. A usable one can.
    const slip = row({ isBaseline: true, moistureLevel: -1 });
    expect(first(row({}), slip)).toEqual({ goalText: "—", status: "—" });
    expect(first(row({}), slip, row({ isBaseline: true, moistureLevel: 11 })).goalText).toBe("≤11%");
    // A reference saved without its leading zero still sets the goal.
    const board = { surfaceType: "plasterboard" };
    expect(first(row({ ...board, moistureLevel: 1.3 }), row({ ...board, moistureLevel: ".5", isBaseline: true }))).toEqual({ goalText: "≤0.5%", status: "MONITORING" });
  });

  it("reads the shapes a report has always judged, and no others", () => {
    const office = { location: "Office", surfaceType: "carpet", moistureLevel: 32 };
    for (const source of [[office], { a: office }, JSON.stringify([office]), JSON.stringify({ a: office })]) {
      expect(reportMoisture(source).rows.map((r) => [r.location, r.moistureLevel, r.status])).toEqual([["Office", 32, "ABOVE GOAL"]]);
    }
    for (const key of ["moistureLevel", "value", "reading", "moisture"]) {
      expect(reportMoisture([{ material: "carpet", [key]: 32 }]).rows[0], key).toMatchObject({ moistureLevel: 32, status: "ABOVE GOAL" });
    }
    // The office's first report keeps a blank as 0, and the monitoring form can keep a target of its own.
    const blank = { location: "Hall", surfaceType: "Drywall", moistureLevel: 0, depth: "Surface" };
    const form = { location: "Hall", material: "Oak", moistureContent: "14", targetLevel: "10", timestamp: "2026-12-01" };
    for (const source of [{ moistureReadings: [blank], affectedAreas: [], photos: [] }, [form], [{ material: "timber", wme: 12 }]]) {
      const report = reportMoisture(JSON.stringify(source));
      expect(report.rows).toEqual([]);
      // Nothing was judged, so the goals are the whole guide and no one material's.
      expect(report.goals).toHaveLength(MOISTURE_GUIDE_VALUES.length);
    }
    for (const time of ["recordedAt", "timestamp", "readingDate", "date"]) {
      const reference = (moistureLevel: number, day: string) => ({ material: "timber", moistureLevel, isBaseline: true, [time]: day });
      expect(first({ material: "timber", moistureLevel: 16 }, reference(10, "2026-12-01"), reference(18, "2026-12-03")).goalText, time).toBe("≤18%");
    }
    for (const nothing of [null, undefined, "", "not json", [], {}, [null, 7, "x"]]) expect(reportMoisture(nothing).rows).toEqual([]);
  });

  it("agrees with the sign-off on every mix of scale, reference and flag", () => {
    const options = [null, "PERCENT_MC", "WME"].flatMap((unit) =>
      [[false, false], [true, false], [true, true]].flatMap(([isBaseline, isMonitoringPoint]) =>
        [8, 20].map((moistureLevel) => ({ unit, isBaseline, isMonitoringPoint, moistureLevel })),
      ),
    );
    let compared = 0;
    for (const a of options) for (const b of options) for (const surfaceType of ["timber", "Timber / Hardwood"]) {
      const rows = [row(a), row({ ...b, surfaceType })];
      const signed = judgeDrying({
        rows: rows.map((r, i) => ({
          id: `r${i}`, location: `Wall ${i}`, depth: null, mapX: null, mapY: null, sketchRoomId: null,
          invalidatedAt: null, ...r, recordedAt: new Date(r.date),
        })) as unknown as DryingReading[],
        sharedRoomNames: [],
      }, {});
      const report = reportMoisture(rows);
      for (const point of signed.points) {
        const shown = report.rows[Number(point.row.id.slice(1))];
        expect(shown.status === "WITHIN GOAL", JSON.stringify(rows)).toBe(point.status === "at-goal");
        expect(shown.status === "—", JSON.stringify(rows)).toBe(point.status === "not-compared");
        compared++;
      }
    }
    expect(compared).toBeGreaterThan(500);
  });

  it("picks the same one of two equal readings however they were loaded, so a saved answer still fits", () => {
    const at = new Date("2026-12-01T00:00:00.000Z");
    const reading = (id: string, over: object) =>
      ({
        ...row({}), id, location: "Hall", depth: "Surface", affectedArea: null, mapX: 1, mapY: 1, sketchRoomId: null,
        sketchRoom: null, invalidatedAt: null, isMonitoringPoint: true, recordedAt: at, createdAt: at, ...over,
      }) as unknown as DryingReading;
    const wet = reading("a", { moistureLevel: 40, recordedAt: new Date(at.getTime() - 60_000) });
    const reference = reading("r", { moistureLevel: 12, location: "Study", isBaseline: true, isMonitoringPoint: false });
    const [b, c] = ["b", "c"].map((id) => reading(id, { moistureLevel: 8, mapX: 2 }));
    const later = reading("0", { moistureLevel: 8, mapX: 2, createdAt: new Date(at.getTime() + 1) });
    const orders = [[wet, reference, b, c, later], [later, c, b, reference, wet], [wet, later, c, reference, b]];
    for (const rows of orders) {
      const { points } = judgeDrying({ rows, sharedRoomNames: [] }, {}, { a: "b" });
      expect(points.map((p) => [p.row.id, p.status]).sort()).toEqual([["a", "measured-again"], ["b", "at-goal"]]);
    }
  });
});
