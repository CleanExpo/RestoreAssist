import { describe, it, expect, beforeEach } from "vitest";
import {
  clearDemoSketchStore,
  listDemoSketches,
  upsertDemoSketch,
} from "@/lib/inspections/demo-sketch-store";
import { DEMO_INSPECTION_ID } from "@/lib/inspections/demo-inspection";

describe("demo-sketch-store", () => {
  beforeEach(() => {
    clearDemoSketchStore(DEMO_INSPECTION_ID);
  });

  it("upserts and lists sketches per floor", () => {
    expect(listDemoSketches(DEMO_INSPECTION_ID)).toEqual([]);
    upsertDemoSketch(DEMO_INSPECTION_ID, {
      floorNumber: 0,
      floorLabel: "Ground Floor",
      sketchData: { objects: [{ id: "r1", type: "room" }] },
    });
    const listed = listDemoSketches(DEMO_INSPECTION_ID);
    expect(listed).toHaveLength(1);
    expect(listed[0].floorLabel).toBe("Ground Floor");
    expect(listed[0].id).toMatch(/^demo-sketch-/);

    upsertDemoSketch(DEMO_INSPECTION_ID, {
      floorNumber: 0,
      sketchData: { objects: [{ id: "r1" }, { id: "r2" }] },
    });
    expect(listDemoSketches(DEMO_INSPECTION_ID)[0].sketchData).toEqual({
      objects: [{ id: "r1" }, { id: "r2" }],
    });
  });
});