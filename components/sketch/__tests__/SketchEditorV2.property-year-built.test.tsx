import { describe, expect, it } from "vitest";
import {
  buildingContextFromSketchReportPrefillApi,
  normalizePropertyYearBuilt,
} from "@/lib/sketch/sketch-building-context";

/**
 * I-3 / platform audit: the floor-plan WHS gate must see the job build year.
 * Behaviour is covered in sketch-building-context + SketchSelectionPanel.anz;
 * this file guards the report-prefill fallback contract the editor uses when
 * the hub does not pass a year prop (deep links, legacy embeds).
 */
describe("SketchEditorV2 building year for WHS (I-3)", () => {
  it("normalizes hub props the same way the editor does", () => {
    expect(normalizePropertyYearBuilt(null)).toBeUndefined();
    expect(normalizePropertyYearBuilt(2020)).toBe(2020);
  });

  it("hydrates year from report-prefill buildingAge when props are empty", () => {
    const ctx = buildingContextFromSketchReportPrefillApi({
      fields: { buildingAge: 2018, propertyPostcode: "3000" },
      lawJurisdiction: "AU",
    });
    expect(ctx.propertyYearBuilt).toBe(2018);
    expect(ctx.country).toBe("AU");
  });
});