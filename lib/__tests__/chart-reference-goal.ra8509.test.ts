import { describe, expect, it } from "vitest";
import {
  chartReadingGoal,
  chartReferenceLines,
  getMoistureStatus,
  pickReferenceReadings,
} from "@/lib/iicrc-dry-standards";

// RA-8509: the moisture charts drew only the fixed guide line. These are the
// two rules every chart now calls: the job's reference reading wins, and the
// guide applies only when there is none.

describe("chartReadingGoal", () => {
  it("uses the material's reference reading when one exists", () => {
    // Timber guide: dry at 19. Reference from unaffected timber: 12.
    const goal = chartReadingGoal(
      { surfaceType: "Timber", moistureLevel: 14 },
      { timber: 12 },
    );
    expect(goal).toEqual({ target: 12, basis: "reference", status: "drying" });
  });

  it("falls back to the guide row when the material has no reference (clean twin)", () => {
    const goal = chartReadingGoal(
      { surfaceType: "Timber", moistureLevel: 14 },
      { plasterboard: 0.8 },
    );
    expect(goal).toEqual({ target: 19, basis: "guide", status: "dry" });
    // Same answer as the guide-only status the charts used before.
    expect(goal.status).toBe(getMoistureStatus(14, "timber"));
  });

  it("judges each material against its own guide row, however it is typed", () => {
    // The trend chart used to judge every location against timber's 19%.
    for (const surfaceType of ["Plasterboard wall", "Drywall", "Gyprock", "GIB board"]) {
      expect(chartReadingGoal({ surfaceType, moistureLevel: 18 })).toEqual({
        target: 1.5,
        basis: "guide",
        status: "wet",
      });
    }
  });

  it("never applies a moisture-content reference to an RH reading", () => {
    const goal = chartReadingGoal(
      { surfaceType: "timber", moistureLevel: 14, unit: "RH" },
      { timber: 12 },
    );
    expect(goal.basis).toBe("guide");
  });

  it("takes references from pickReferenceReadings, skipping an invalidated one", () => {
    const refs = pickReferenceReadings([
      { surfaceType: "timber", moistureLevel: 12, isBaseline: true, unit: null, invalidatedAt: null },
      { surfaceType: "plasterboard", moistureLevel: 0.5, isBaseline: true, unit: null, invalidatedAt: "2026-11-20T00:00:00Z" },
    ]);
    expect(chartReadingGoal({ surfaceType: "timber", moistureLevel: 13 }, refs).basis).toBe("reference");
    expect(chartReadingGoal({ surfaceType: "plasterboard", moistureLevel: 1 }, refs).basis).toBe("guide");
  });
});

describe("chartReferenceLines", () => {
  const on = (...surfaceTypes: string[]) => surfaceTypes.map((surfaceType) => ({ surfaceType }));

  it("draws a reference only for readings on its own meter scale", () => {
    const refs = { "timber (WME)": 12 };
    expect(chartReferenceLines([{ surfaceType: "Timber", unit: "PERCENT_MC" }], refs)).toEqual([]);
    expect(chartReferenceLines([{ surfaceType: "Timber", unit: "WME" }], refs)).toEqual([
      { material: "Timber", scale: "WME", label: "Timber (WME)", target: 12 },
    ]);
  });

  it("names the scale of each line, so two limits for one material can be told apart", () => {
    const lines = chartReferenceLines(
      [{ surfaceType: "Timber", unit: "WME" }, { surfaceType: "Timber", unit: "PERCENT_MC" }],
      { "timber (WME)": 10, "timber (% MC)": 15 },
    );
    expect(lines.map((l) => [l.label, l.target])).toEqual([["Timber (WME)", 10], ["Timber (% MC)", 15]]);
  });

  it("returns one line per material on the chart with a reference, first spelling kept", () => {
    expect(
      chartReferenceLines(on("Timber", "timber ", "Plasterboard", "Carpet"), {
        timber: 12,
        carpet: 2,
        concrete: 3,
      }),
    ).toEqual([
      { material: "Timber", scale: null, label: "Timber", target: 12 },
      { material: "Carpet", scale: null, label: "Carpet", target: 2 },
    ]);
  });

  it("is empty when no material on the chart has a reference (guide line case)", () => {
    expect(chartReferenceLines(on("Timber"), { concrete: 3 })).toEqual([]);
    expect(chartReferenceLines(on("Timber"))).toEqual([]);
  });
});
