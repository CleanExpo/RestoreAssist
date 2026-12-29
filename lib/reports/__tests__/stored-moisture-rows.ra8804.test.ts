import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { evaluateDryingGoal, hasGuideValue, moistureRowGoal } from "@/lib/iicrc-dry-standards";
import { isMoistureContentUnit } from "@/lib/moisture/units";
import { CLIENT_REPORT_SELECT, savedReportMoisture, toClientReportView } from "@/lib/portal/client-report-view";
import { judgeStoredRows, moistureOmittedNotice, storedMoistureRows } from "../stored-moisture-rows";

const hall = { location: "Hall", surfaceType: "timber", moistureLevel: 30, unit: "WME" };
const view = (moistureReadings: unknown, inspection: unknown = null) =>
  toClientReportView({ id: "r1", moistureReadings: JSON.stringify(moistureReadings), inspection } as never);

describe("readings kept in a report's own JSON", () => {
  it.each([
    ["a plain list", [hall]],
    ["the technician form's envelope", { moistureReadings: [hall], affectedAreas: [], scopeItems: [], photos: [] }],
    ["rows under their own keys", { a: hall }],
  ])("are found in %s, by the client copy too", (_what, stored) => {
    expect(storedMoistureRows(stored)).toMatchObject([{ location: "Hall", moistureLevel: 30, unit: "WME" }]);
    expect(view(stored).moistureReadings).toMatchObject([{ location: "Hall", readingText: "30% WME" }]);
  });

  it("an envelope without readings has none", () => {
    expect(storedMoistureRows({ moistureReadings: [], affectedAreas: [{ value: 3 }] })).toEqual([]);
  });

  it.each(["value", "reading", "moisture"])("a reference kept as '%s' sets the goal", (key) => {
    const rows = view([
      { surfaceType: "timber", [key]: 10, isBaseline: true },
      { surfaceType: "timber", [key]: 15 },
    ]).moistureReadings;
    expect(rows.map((r) => [r.goalText, r.status])).toEqual([["≤10%", "REFERENCE"], ["≤10%", "MONITORING"]]);
  });

  it("the newest reference counts, whichever name its date has", () => {
    const [, , reading] = view([
      { surfaceType: "timber", value: 9, isBaseline: true, readingDate: "2026-12-02" },
      { surfaceType: "timber", value: 14, isBaseline: true, date: "2026-12-01" },
      { surfaceType: "timber", value: 12 },
    ]).moistureReadings;
    expect(reading.goalText).toBe("≤9%");
  });

  it("the monitoring form's figures are shown, held to the target typed beside them", () => {
    // MonitoringVerificationProcedures saves these names, every value as text.
    const typed = { location: "Hall", material: "timber", moistureContent: "15", targetLevel: "12", timestamp: "2026-12-01T00:00:00Z" };
    const copy = view([typed]);
    expect(copy.moistureReadings).toMatchObject([{ readingText: "15%", goalText: "≤12%", status: "MONITORING" }]);
    // The goal table prints the same limit, never a looser one.
    expect(copy.dryingGoalRows).toEqual([expect.objectContaining({ material: "timber", target: 12 })]);
    // A loose target can't make a wet reading pass: timber's guide value stands.
    expect(view([{ ...typed, moistureContent: "24", targetLevel: "30" }]).moistureReadings[0]).toMatchObject({ goalText: "≤19%", status: "MONITORING" });
  });

  it.each(["WME", "%MC", null])("the target typed beside a row tightens a reference too, and never loosens it (%s)", (unit) => {
    const reference = { location: "Study", surfaceType: "timber", moistureLevel: 18, unit, isBaseline: true };
    const typed = (targetLevel: string) =>
      view([reference, { location: "Hall", surfaceType: "timber", moistureLevel: 15, unit, targetLevel }]).moistureReadings[1];
    expect(typed("12").status).toBe("MONITORING");
    expect(typed("30")).toMatchObject({ goalText: expect.stringContaining("18"), status: "NOT COMPARED" });
  });

  it.each([[false], [true]])("one room's typed target never changes another room's verdict (reversed: %s)", (reversed) => {
    const typed = [
      { location: "Kitchen", material: "timber", moistureContent: "15", targetLevel: "16" },
      { location: "Hall", material: "timber", moistureContent: "10", targetLevel: "11" },
    ];
    const rows = view(reversed ? typed.reverse() : typed).moistureReadings;
    expect(rows.find((r) => r.location === "Kitchen")).toMatchObject({ goalText: "≤16%", status: "NOT COMPARED" });
    expect(rows.find((r) => r.location === "Hall")).toMatchObject({ goalText: "≤11%", status: "NOT COMPARED" });
  });

  it("a typed target never loosens a like material's goal", () => {
    const study = { location: "Study", surfaceType: "timber", moistureLevel: 30, unit: "WME", isBaseline: true };
    const ply = { location: "Hall", surfaceType: "Plywood", moistureLevel: 22, unit: "WME" };
    for (const row of [ply, { ...ply, targetLevel: "25" }]) {
      expect(view([study, row]).moistureReadings[1]).toMatchObject({ goalText: "≤19% WME", status: "MONITORING" });
    }
  });

  it("a typed target is never printed as a reference reading", () => {
    const study = { location: "Study", surfaceType: "timber", moistureLevel: 18, unit: "WME", isBaseline: true };
    const copy = view([study, { location: "Hall", surfaceType: "timber", moistureLevel: 15, unit: "WME", targetLevel: "12" }]);
    expect(copy.dryingGoalRows).toMatchObject([
      { target: 18, basis: "reference" },
      { target: 12, basis: "typed" },
    ]);
  });

  it("a typed target gives no goal to a material that has none", () => {
    const tile = { location: "Hall", material: "Ceramic tile", moistureContent: "8", targetLevel: "12" };
    const copy = view([tile]);
    expect(copy.moistureReadings).toMatchObject([{ goalText: "Needs a reference", status: "NOT COMPARED" }]);
    expect(copy.dryingGoalRows).toMatchObject([{ target: null }]);
    const office = judgeStoredRows(storedMoistureRows([tile]));
    expect(office.readings).toMatchObject([{ goalText: "Needs a reference", status: "NOT COMPARED" }]);
  });

  it("the goal stored for the job is used, as it is for the job's own readings", () => {
    const [row] = view([{ location: "Hall", surfaceType: "timber", value: 15 }], {
      id: "i1",
      moistureReadings: [],
      dryingGoalRecord: { materialTargets: { timber: 12 } },
    }).moistureReadings;
    expect(row).toMatchObject({ goalText: "≤12%", status: "MONITORING" });
  });

  it("a saved copy never calls a reading dry: nobody can say which point or visit it was", () => {
    const rows = view([{ ...hall, moistureLevel: 9 }, hall]).moistureReadings;
    expect(rows.map((r) => r.status)).toEqual(["NOT COMPARED", "ABOVE GOAL"]);
  });

  it("a figure saved as 'wme' keeps its scale", () => {
    expect(view([{ location: "Hall", surfaceType: "timber", wme: 30 }]).moistureReadings).toMatchObject([
      { readingText: "30% WME", unit: "WME" },
    ]);
  });

  it("a reference whose scale isn't known is never printed as a goal", () => {
    const tile = { location: "Study", surfaceType: "Ceramic tile", isBaseline: true };
    const copy = view([{ ...tile, moistureLevel: 9 }, hall, { ...hall, unit: "%MC" }]);
    expect(copy.dryingGoalRows!.find((g) => g.material === "ceramic tile")).toMatchObject({ target: null });
  });

  it("readings kept only in the structured report reach the office PDF and the client copy alike", () => {
    const detailedReport = JSON.stringify({ type: "restoration_inspection_report", moistureReadings: [hall] });
    for (const column of [null, "[]", "not json"]) {
      expect(storedMoistureRows(savedReportMoisture(column, detailedReport))).toMatchObject([{ location: "Hall", moistureLevel: 30 }]);
    }
    expect(toClientReportView({ id: "r1", detailedReport } as never).moistureReadings).toHaveLength(1);
  });

  it.each(["12-18", "15% RH"])("'%s' is shown as it was saved, with no verdict", (value) => {
    expect(view([{ location: "Hall", surfaceType: "timber", value }]).moistureReadings[0]).toMatchObject({ readingText: value, status: "—" });
  });

  it("a withdrawn reading is left out", () => {
    expect(view([{ ...hall, invalidatedAt: "2026-12-01T00:00:00Z" }]).moistureReadings).toEqual([]);
  });

  it("a reading with no material is never within goal, unlike one marked Other", () => {
    expect(moistureRowGoal({ moistureLevel: 8 }, {})).toMatchObject({ goalText: "Needs a material", status: "NOT COMPARED" });
    expect(view([{ location: "Hall", value: 8 }]).moistureReadings[0].status).toBe("NOT COMPARED");
    expect(moistureRowGoal({ material: "Other", moistureLevel: 8 }, {}).status).toBe("WITHIN GOAL");
  });
});

describe("what the guide can't judge", () => {
  it("a unit typed with a space is still moisture, so a wet reading isn't dropped", () => {
    for (const unit of ["% MC", "%MC", "percent_mc", " WME "]) expect(isMoistureContentUnit(unit), unit).toBe(true);
    for (const unit of ["RH", "% RH", "CELSIUS"]) expect(isMoistureContentUnit(unit), unit).toBe(false);
  });

  it("a finish that looks like timber isn't timber, and tile has no guide value", () => {
    for (const name of ["Wood-look ceramic tile", "Wood effect tile", "Faux wood tile", "Porcelain on timber"]) {
      expect(hasGuideValue(name), name).toBe(false);
    }
    for (const name of ["Wood-look vinyl", "Timber floor", "Wooden skirting", "Carpet tile"]) {
      expect(hasGuideValue(name), name).toBe(true);
    }
  });

  it.each([NaN, -1])("a level of %s never passes", (moistureLevel) => {
    const { failing } = evaluateDryingGoal([
      { id: "a", location: "Hall", surfaceType: "timber", unit: "WME", moistureLevel } as never,
    ]);
    expect(failing).toHaveLength(1);
  });
});

describe("a long job's client copy", () => {
  const row = (id: number, over: object = {}) => ({
    id: `r${id}`, location: "Hall", surfaceType: "timber", depth: "Surface", sketchRoomId: null, mapX: null, mapY: null,
    moistureLevel: 9, unit: "WME", isBaseline: false, createdAt: null,
    recordedAt: new Date(Date.UTC(2026, 0, 1) + id * 60_000), ...over,
  });

  it("keeps an old wet point and the reference, and says how many it left out", () => {
    const moistureReadings = [
      row(0, { location: "Study", moistureLevel: 12, isBaseline: true }),
      row(1, { location: "Laundry", moistureLevel: 30 }),
      ...Array.from({ length: 519 }, (_, i) => row(i + 2)),
      row(521, { location: "Attic", moistureLevel: 28 }),
    ];
    // The query hands over every row: a limit there would drop the newest ones.
    const query = CLIENT_REPORT_SELECT.inspection.select.moistureReadings;
    expect(query).toMatchObject({ where: { invalidatedAt: null }, orderBy: { recordedAt: "asc" } });
    const { take = Infinity } = query as { take?: number };
    const copy = view(null, { id: "i1", moistureReadings: moistureReadings.slice(0, take) });
    expect(copy.moistureReadings).toHaveLength(500);
    expect(copy.moistureReadings.slice(0, 2)).toMatchObject([
      { location: "Study", status: "REFERENCE" },
      { location: "Laundry", status: "ABOVE GOAL" },
    ]);
    // The newest one, a wet point nobody had read before, is still there.
    expect(copy.moistureReadings.at(-1)).toMatchObject({ location: "Attic", status: "ABOVE GOAL" });
    expect(copy.moistureReadingsOmitted).toBe(22);
    expect(moistureOmittedNotice(22)).toMatch(/^22 earlier readings are not shown here/);
    expect(moistureOmittedNotice(0)).toBeNull();
  });
});
