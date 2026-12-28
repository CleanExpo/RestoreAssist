import { describe, expect, it } from "vitest";
import { calculateClassificationPreview } from "../classification-preview";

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
    expect(preview()?.avgMoisture).toBe(20);
  });
});
