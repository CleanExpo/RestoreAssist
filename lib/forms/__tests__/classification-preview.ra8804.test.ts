import { describe, expect, it } from "vitest";
import { calculateClassificationPreview, suggestionMoisture } from "../classification-preview";

const wet = { location: "Lounge", surfaceType: "timber", moistureLevel: 20, depth: "Surface", unit: null };
const preview = (...others: Array<Partial<typeof wet> & { isBaseline?: boolean; invalidatedAt?: string | null; unit?: string | null }>) =>
  calculateClassificationPreview({
    affectedAreas: [{ roomZoneId: "Lounge", affectedSquareFootage: 8, waterSource: "Clean Water" }],
    moistureReadings: [wet, ...others.map((over) => ({ ...wet, ...over }))],
  });

describe("the classification preview (RA-8804)", () => {
  it.each([
    ["withdrawn", { moistureLevel: 1, invalidatedAt: "2026-12-20T00:00:00Z" }],
    ["reference", { moistureLevel: 10, isBaseline: true }],
    ["humidity", { moistureLevel: 85, unit: "RH" }],
    ["temperature", { moistureLevel: 18, unit: "CELSIUS" }],
  ])("a %s reading changes nothing", (_what, other) => {
    expect(preview(other)).toEqual(preview());
    expect(preview()?.averages).toEqual([{ scale: null, average: 20 }]);
    // The suggested class is based on the same readings.
    expect(suggestionMoisture([wet, { ...wet, ...other }])).toBe(20);
  });

  it("averages each meter scale by itself, and the wettest one sets the class", () => {
    const wme = { surfaceType: "carpet", moistureLevel: 28, unit: "WME" };
    const mc = { surfaceType: "carpet", moistureLevel: 2, unit: "PERCENT_MC" };
    const result = calculateClassificationPreview({
      affectedAreas: [{ roomZoneId: "Lounge", affectedSquareFootage: 8, waterSource: "Clean Water" }],
      moistureReadings: [{ ...wet, ...wme }, { ...wet, ...mc }, { ...wet, ...mc }],
    });
    expect(result?.averages).toEqual([{ scale: "WME", average: 28 }, { scale: "% MC", average: 2 }]);
    // Averaged together they read 10.7, which is Class 1.
    expect(result?.class).toBe("2");
    expect(suggestionMoisture([{ ...wet, ...wme }, { ...wet, ...mc }])).toBe(28);
  });

  it("suggests nothing from humidity alone", () => {
    expect(suggestionMoisture([{ ...wet, moistureLevel: 85, unit: "RH" }])).toBeUndefined();
  });
});
