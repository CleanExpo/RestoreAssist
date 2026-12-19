import { describe, expect, it } from "vitest";
import { extractSketchEstimate } from "@/lib/sketch-estimate-extractor";

// A measured 3 m × 3 m room (100 px per metre) with the given ceiling height.
function floorWithCeiling(ceilingHeightM: number) {
  return [
    {
      floorLabel: "Ground",
      sketchData: {
        scaleConfig: { pxPerMetre: 100 },
        objects: [
          {
            type: "polygon",
            points: [
              { x: 0, y: 0 },
              { x: 300, y: 0 },
              { x: 300, y: 300 },
              { x: 0, y: 300 },
            ],
            data: {
              type: "room",
              id: "r1",
              name: "Lounge",
              provenance: "operator_measured",
              captureAdapter: "manual",
              ceilingHeightM,
            },
          },
        ],
      },
    },
  ] as Parameters<typeof extractSketchEstimate>[0];
}

const wallLines = (h: number) =>
  extractSketchEstimate(floorWithCeiling(h)).lineItems.filter((l) =>
    l.id.endsWith("-walls"),
  );

describe("estimate wall area uses the same ceiling range as the room record", () => {
  it("bills walls for a plausible ceiling (perimeter 12 m × 2.7 m)", () => {
    const walls = wallLines(2.7);
    expect(walls).toHaveLength(1);
    expect(walls[0].quantity).toBeCloseTo(32.4, 1);
  });

  it.each([0.5, 30])("bills no wall area for an implausible %s m ceiling", (h) => {
    expect(wallLines(h)).toHaveLength(0);
  });

  // The saved-room fallback (no measured room on the canvas) uses the same rule.
  const savedWalls = (heightM: number) =>
    extractSketchEstimate([
      {
        floorLabel: "Ground",
        sketchData: { objects: [] },
        savedRooms: [{ name: "Lounge", areaM2: 9, perimeterM: 12, heightM, provenance: "operator_measured" }],
      },
    ] as Parameters<typeof extractSketchEstimate>[0]).lineItems.filter((l) => l.id.endsWith("-walls"));

  it("saved-room fallback bills the same walls for a plausible ceiling", () => {
    expect(savedWalls(2.7)).toHaveLength(1);
    expect(savedWalls(2.7)[0].quantity).toBeCloseTo(32.4, 1);
  });

  it.each([0.5, 1.79, 8.01, 30])("saved-room fallback bills no wall area for %s m", (h) => {
    expect(savedWalls(h)).toHaveLength(0);
  });
});
