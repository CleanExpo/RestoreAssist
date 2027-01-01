import { describe, expect, it } from "vitest";
import { parseUnitPlacement } from "../unit-input";

describe("parseUnitPlacement", () => {
  it("accepts a label and a known type, trimming the label", () => {
    expect(parseUnitPlacement({ unitLabel: "  AM-07 ", equipmentType: "AIR_MOVER_AXIAL" })).toEqual({
      ok: true,
      data: { unitLabel: "AM-07", equipmentType: "AIR_MOVER_AXIAL" },
    });
  });
  it("refuses unknown fields, blank or long labels, and unknown types", () => {
    expect(parseUnitPlacement(null).ok).toBe(false);
    expect(parseUnitPlacement({ unitLabel: "A", equipmentType: "AIR_MOVER_AXIAL", rate: 1 }).ok).toBe(false);
    expect(parseUnitPlacement({ unitLabel: "  ", equipmentType: "AIR_MOVER_AXIAL" }).ok).toBe(false);
    expect(parseUnitPlacement({ unitLabel: "x".repeat(41), equipmentType: "AIR_MOVER_AXIAL" }).ok).toBe(false);
    expect(parseUnitPlacement({ unitLabel: "A", equipmentType: "TOASTER" }).ok).toBe(false);
  });
});
