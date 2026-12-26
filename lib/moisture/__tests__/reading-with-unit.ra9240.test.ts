import { describe, expect, it } from "vitest";
import { buildScopeUserMessage } from "@/lib/scope-narrative-prompts";
import { dryingHistory, dryingHistoryTake } from "../drying-history-limit";
import { readingWithUnit } from "../units";

describe("readingWithUnit (RA-9240)", () => {
  it.each([
    [12, null, "12%"],
    [12, "PERCENT_MC", "12%"],
    [55, "RH", "55% RH"],
    [18, "CELSIUS", "18 °C"],
    [7, "%WME", "7 %WME"],
  ])("%d in %s reads %s", (level, unit, text) => {
    expect(readingWithUnit(level, unit)).toBe(text);
  });
});

describe("dryingHistory (RA-9240)", () => {
  it("knows a full page from one that was cut short", () => {
    expect(dryingHistoryTake(2)).toBe(3);
    expect(dryingHistory([1, 2], 2)).toEqual({ readings: [1, 2], cutShort: false });
    expect(dryingHistory([1, 2, 3], 2)).toEqual({ readings: [1, 2], cutShort: true });
  });
});

describe("scope narrative input (RA-9240)", () => {
  it("states a humidity reading as humidity, with no goal, and does not count it as dry", () => {
    const text = buildScopeUserMessage({
      propertyAddress: "1 Test St",
      inspectionDate: null,
      damageCategory: "CAT_1",
      damageClass: "CLASS_1",
      lossSourceIdentified: false,
      affectedAreaM2: 10,
      equipment: [],
      totalEstimatedAmps: 0,
      moistureReadings: [
        { location: "Hall", surfaceType: "timber", moistureLevel: 5, unit: "RH", target: null, status: "NOT ASSESSED" },
      ],
    });
    expect(text).toContain("Hall (timber): 5% RH [not a moisture reading");
    expect(text).toContain("0 WET · 0 DRYING · 0 DRY");
  });
});
