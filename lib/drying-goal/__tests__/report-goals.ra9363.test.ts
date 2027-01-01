/**
 * RA-9363: the report's moisture table uses the sign-off's rule for a goal, so a
 * client never reads "within goal" for a wall the sign-off wouldn't pass.
 */
import { describe, expect, it } from "vitest";
import { judgeDrying, type DryingReading } from "@/lib/drying-goal/evidence";
import { MOISTURE_GUIDE_VALUES, getDryStandard } from "@/lib/iicrc-dry-standards";
import { reportFigure, reportGoals, reportReadingText } from "@/lib/drying-goal/report-goals";
import { relationalMoistureToPdfRows } from "@/lib/reports/pdf-moisture-readings";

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
const first = (...rows: Record<string, unknown>[]) => reportGoals(rows).rowGoal(0);

describe("RA-9363: one goal rule for the report and the sign-off", () => {
  it("gives no verdict on a reading whose scale nobody recorded once others name theirs", () => {
    expect(first(row({ unit: null }), row({ unit: "WME", surfaceType: "carpet" }))).toEqual({ goalText: "—", status: "—" });
    // Nobody named a scale on the whole job: the guide applies, as on older reports.
    expect(first(row({ unit: null })).status).toBe("WITHIN GOAL");
  });

  it("never lets a point being dried be its own reference", () => {
    const wet = row({ moistureLevel: 40, isBaseline: true, isMonitoringPoint: true });
    expect(first(wet)).toEqual({ goalText: `≤${GUIDE}%`, status: "ABOVE GOAL" });
    expect(reportGoals([wet]).table()).toEqual([{ material: "timber", target: `≤${GUIDE}% MC`, basis: "guide" }]);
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

  it("gives no verdict on a WME reading with no WME reference", () => {
    expect(first(row({ unit: "WME", moistureLevel: 5 }))).toEqual({ goalText: "—", status: "—" });
    expect(reportGoals([row({ unit: "WME" })]).table()).toEqual([{ material: "timber", target: null, basis: null }]);
  });

  it("lists each material once for each meter scale, with the goal its rows use", () => {
    const rows = [
      row({ moistureLevel: 13 }),
      row({ unit: "WME", moistureLevel: 20 }),
      row({ isBaseline: true, moistureLevel: 11 }),
      row({ isBaseline: true, unit: "WME", moistureLevel: 17 }),
    ];
    const goals = reportGoals(rows);
    expect(goals.table().map((g) => g.target).sort()).toEqual(["≤11% MC", "≤17% WME"]);
    expect([goals.rowGoal(0).goalText, goals.rowGoal(1).goalText]).toEqual(["≤11%", "≤17% WME"]);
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

  it("remembers the scale a withdrawn reading named, and never shows that reading", () => {
    const saved = (over: object) => ({
      location: "Hall", surfaceType: "timber", moistureLevel: 10, unit: null as string | null, invalidatedAt: null as Date | null, ...over,
    });
    const rows = relationalMoistureToPdfRows([saved({}), saved({ unit: "WME", moistureLevel: 33, invalidatedAt: new Date() })]);
    expect(rows.map((r) => r.moistureLevel)).toEqual([10]);
    expect(reportGoals(rows).rowGoal(0)).toEqual({ goalText: "—", status: "—" });
    expect(reportGoals(relationalMoistureToPdfRows([saved({})])).rowGoal(0).status).toBe("WITHIN GOAL");
  });

  it("says a reference was recorded even when it can't be used", () => {
    const report = reportGoals([row({ unit: null, isBaseline: true }), row({ moistureLevel: 10 })]);
    expect([report.referenceRecorded, report.table()]).toEqual([true, [{ material: "timber", target: null, basis: null }]]);
    expect(reportGoals([row({}), row({ isBaseline: true, isMonitoringPoint: true })]).referenceRecorded).toBe(false);
  });

  it("reads a whole figure or nothing", () => {
    const figures = [["11%", 11], [" 11.5 % ", 11.5], [0, 0], ["0", 0], ["1garbage", null], ["", null], [null, null], ["%", null]] as const;
    for (const [value, figure] of figures) expect(reportFigure({ moistureLevel: value }), String(value)).toBe(figure);
    expect(reportFigure({ moistureLevel: "", value: 12 })).toBe(12);
    expect(first(row({ moistureLevel: -1 }))).toEqual({ goalText: "—", status: "—" });
    expect([reportReadingText(0, null), reportReadingText(20, "WME"), reportReadingText(45, "CELSIUS"), reportReadingText(60, "%RH")]).toEqual(["0%", "20% WME", "45 CELSIUS", "60%RH"]);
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
      const report = reportGoals(rows);
      for (const point of signed.points) {
        const shown = report.rowGoal(Number(point.row.id.slice(1)));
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
