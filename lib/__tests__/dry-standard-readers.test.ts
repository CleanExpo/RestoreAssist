/**
 * RA-8508 review round (discovery sweep, 21/11/2026). Three kinds of defect:
 *
 *  1. A reader decided a drying goal or a dry/wet status without calling the
 *     owner in lib/iicrc-dry-standards.ts (PDF Section 4 bands, PDF Section 9
 *     table, the daily monitoring report's own threshold copy, the trend chart).
 *  2. The set of readings that count (progress vs reference, invalidated, unit)
 *     was decided separately by each reader.
 *  3. The attribution guard was a term list over source lines and missed
 *     wording such as "target thresholds per §11.4" (see the attribution test).
 *
 * Each test here asserts on the owner's output, so a reader that stops calling
 * the owner, or an owner that loses a rule, turns these red.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { PDFParse } from "pdf-parse";
import { generateIICRCReportPDF } from "@/lib/generate-iicrc-report-pdf";
import {
  evaluateDryingGoal,
  getDryStandard,
  isProgressReading,
  moistureRowGoal,
  pickReferenceReadings,
  readingGoalStatus,
  resolveDryingGoal,
} from "@/lib/iicrc-dry-standards";
import { reportGoals } from "@/lib/drying-goal/report-goals";
import { isMoistureContentUnit } from "@/lib/moisture/units";
import { relationalMoistureToPdfRows } from "@/lib/reports/pdf-moisture-readings";
import { buildDryingTimeline, isAreaAtDryingGoal } from "@/lib/portal/drying-timeline";

const t = (iso: string) => new Date(iso);

describe("kind 2: one rule for which readings count", () => {
  it("a progress reading is neither a reference nor invalidated", () => {
    expect(isProgressReading({ isBaseline: false })).toBe(true);
    expect(isProgressReading({ isBaseline: true })).toBe(false);
    expect(isProgressReading({ isBaseline: false, invalidatedAt: t("2026-11-01T00:00:00Z") })).toBe(false);
  });

  it("moisture-content units: no unit, PERCENT_MC and WME count; RH and CELSIUS do not", () => {
    expect(isMoistureContentUnit(null)).toBe(true);
    expect(isMoistureContentUnit("PERCENT_MC")).toBe(true);
    expect(isMoistureContentUnit("WME")).toBe(true);
    expect(isMoistureContentUnit("RH")).toBe(false);
    expect(isMoistureContentUnit("CELSIUS")).toBe(false);
  });

  it("a WME baseline is a reference; an RH baseline is not", () => {
    expect(
      pickReferenceReadings([
        { surfaceType: "timber", moistureLevel: 12, isBaseline: true, unit: "WME" },
        { surfaceType: "carpet", moistureLevel: 55, isBaseline: true, unit: "RH" },
      ]),
    ).toEqual({ timber: 12 });
  });

  it("a reference never sets the goal for a non-moisture-content reading", () => {
    const result = evaluateDryingGoal(
      [{ location: "Lounge", surfaceType: "timber", moistureLevel: 10, unit: "RH" }],
      {},
      { timber: 12.5 },
    );
    expect(result.snapshot[0]).toMatchObject({ targetBasis: "guide" });
  });

  it("the portal timeline ignores invalidated readings", () => {
    const [state] = buildDryingTimeline({ sharedRoomNames: [],
      areas: [{ id: "a1", roomZoneId: "Lounge" }],
      now: t("2026-11-05T00:00:00Z"),
      readings: [
        { location: "Lounge", surfaceType: "timber", moistureLevel: 22, recordedAt: t("2026-11-03T00:00:00Z") },
        // later reading, invalidated: it must not make the area look dry
        { location: "Lounge", surfaceType: "timber", moistureLevel: 10, recordedAt: t("2026-11-04T00:00:00Z"), invalidatedAt: t("2026-11-04T01:00:00Z") },
        { location: "Hallway", surfaceType: "timber", moistureLevel: 12.5, recordedAt: t("2026-11-01T00:00:00Z"), isBaseline: true },
      ],
    });
    expect(isAreaAtDryingGoal(state)).toBe(false);
  });
});

describe("kind 2: no reader re-writes the progress-reading rule", () => {
  it("only the owner filters on isBaseline and invalidatedAt together", () => {
    const root = join(__dirname, "..", "..");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === "node_modules" || name === ".next" || name === "__tests__") continue;
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(name)) files.push(p);
      }
    };
    for (const d of ["app", "lib", "components"]) walk(join(root, d));
    const rule = /isBaseline\s*&&\s*!\s*[\w.?]*invalidatedAt|invalidatedAt\s*&&\s*!\s*[\w.?]*isBaseline/;
    const hits = files
      .filter((f) => !f.endsWith(join("lib", "iicrc-dry-standards.ts")))
      .filter((f) => rule.test(readFileSync(f, "utf8")))
      .map((f) => relative(root, f));
    expect(hits).toEqual([]);
    // positive control: the rule sees the hand-written form
    expect(rule.test("(r) => !r.isBaseline && !r.invalidatedAt")).toBe(true);
  });
});

describe("kind 1: every reader gets the goal from the owner", () => {
  it("guide and stored-target lookups ignore case and spaces", () => {
    expect(getDryStandard(" Plasterboard").material).toBe("plasterboard");
    const result = evaluateDryingGoal(
      [{ location: "Bath", surfaceType: "Plasterboard", moistureLevel: 10 }],
      { plasterboard: 1.5 },
      {},
    );
    expect(result.failing).toHaveLength(1);
    expect(result.failing[0]).toMatchObject({ target: 1.5, basis: "guide" });
  });

  it("PDF Section 4 rows judge a reading against the job's reference, not fixed bands", () => {
    const refs = { timber: 12.5 };
    const row = moistureRowGoal({ material: "timber", moistureLevel: 15 }, refs);
    expect(row.goalText).toBe("≤12.5%");
    expect(row.status).not.toBe("WITHIN GOAL");
    expect(moistureRowGoal({ material: "timber", moistureLevel: 12 }, refs).status).toBe("WITHIN GOAL");
    // a reference reading is labelled as such, never judged against itself
    expect(moistureRowGoal({ material: "timber", moistureLevel: 12.5, isBaseline: true }, refs).status).toBe("REFERENCE");
    // no reference: the guide value, not a hard-coded 14% / 18%
    expect(moistureRowGoal({ material: "plasterboard", moistureLevel: 1 }, refs).goalText).toBe(
      `≤${getDryStandard("plasterboard").dryThreshold}%`,
    );
  });

  it("PDF Section 9 lists a guide row for every monitored material without a reference", () => {
    const rows = reportGoals([
      { surfaceType: "timber", moistureLevel: 12.5, isBaseline: true },
      { surfaceType: "timber", moistureLevel: 15 },
      { surfaceType: "carpet", moistureLevel: 8 },
    ]).table();
    expect(rows).toEqual([
      { material: "timber", target: "≤12.5% MC", basis: "reference" },
      { material: "carpet", target: `≤${getDryStandard("carpet").dryThreshold}% MC`, basis: "guide" },
    ]);
  });

  it("PDF Section 9 shows the full guide table, marked as a guide, when nothing was measured", () => {
    const rows = reportGoals([]).table();
    expect(rows.length).toBeGreaterThan(5);
    expect(rows.every((r) => r.basis === "guide")).toBe(true);
  });

  it("PDF rows keep the unit, so an RH baseline never becomes a moisture goal (verdict round)", () => {
    const rows = relationalMoistureToPdfRows([
      { location: "Hallway", surfaceType: "timber", moistureLevel: 55, unit: "RH", isBaseline: true },
      { location: "Lounge", surfaceType: "timber", moistureLevel: 20, unit: null },
    ]);
    expect(rows[0].unit).toBe("RH");
    const goal = reportGoals(rows).table();
    expect(goal).toEqual([{ material: "timber", target: `≤${getDryStandard("timber").dryThreshold}% MC`, basis: "guide" }]);
  });

  it("water assessment counts readings with the owner's status, not its own comparison", () => {
    const refs = { timber: 12.5 };
    // 15% timber against a 12.5% reference is not dry; an RH reading ignores the reference.
    expect(readingGoalStatus({ surfaceType: "timber", moistureLevel: 15, unit: null }, refs).status).not.toBe("dry");
    expect(readingGoalStatus({ surfaceType: "timber", moistureLevel: 15, unit: "RH" }, refs).goal.basis).toBe("guide");
  });

  it("resolveDryingGoal applies a reference only to moisture-content readings", () => {
    expect(resolveDryingGoal("timber", { timber: 12.5 }, undefined, "WME").basis).toBe("reference");
    expect(resolveDryingGoal("timber", { timber: 12.5 }, undefined, "RH").basis).toBe("guide");
  });
});

describe("RA-8517 item 7: the PDF Section 4 footer matches the goal basis", () => {
  async function pdfText(moistureReadings: unknown[]): Promise<string> {
    const bytes = await generateIICRCReportPDF(
      { id: "ra8517-7", reportNumber: "RA8517-7", moistureReadings } as never,
      {},
    );
    const parser = new PDFParse({ data: bytes });
    return (await parser.getText()).text.replace(/\s+/g, " ");
  }

  it("RA-9363: Section 9 prints the goal of each meter scale, as Section 4 does", async () => {
    const base = { location: "Hall", surfaceType: "timber", material: "timber", date: "2026-12-01" };
    const text = await pdfText([
      { ...base, moistureLevel: 13, unit: "PERCENT_MC" },
      { ...base, moistureLevel: 11, unit: "PERCENT_MC", isBaseline: true },
      { ...base, moistureLevel: 22, unit: "WME" },
      { ...base, moistureLevel: 17, unit: "WME", isBaseline: true },
      { ...base, surfaceType: "carpet", material: "carpet", moistureLevel: 30, unit: "WME" },
    ]);
    const section9 = text.slice(text.indexOf("SECTION 9"));
    expect(section9).toContain("Timber 11% MC Reference reading");
    expect(section9).toContain("Timber 17% WME Reference reading");
    expect(section9).toContain("Carpet Not set Needs a reference on the same meter scale");
    const section4 = text.slice(0, text.indexOf("SECTION 9"));
    expect(section4).toContain("22% WME 17% WME");
    expect(section4).toContain("13% 11%");
  });

  it("does not say every material reaches a reference reading when none was recorded", async () => {
    const text = await pdfText([
      { location: "Kitchen", material: "Timber", surfaceType: "Timber", moistureLevel: 22, unit: "%MC" },
      { location: "Lounge", material: "Drywall", surfaceType: "Drywall", moistureLevel: 30, unit: null },
    ]);
    expect(text).toContain("Drying goal:");
    expect(text).not.toContain("must reach its reference reading");
    expect(text).toMatch(/Drying goal:[^.]*guide value/);
  });
});
