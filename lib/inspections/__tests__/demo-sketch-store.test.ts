import { describe, it, expect, beforeEach } from "vitest";
import {
  clearDemoSketchStore,
  listDemoSketches,
  MAX_DEMO_USERS,
  upsertDemoSketch,
} from "@/lib/inspections/demo-sketch-store";
import { DEMO_INSPECTION_ID } from "@/lib/inspections/demo-inspection";

describe("demo-sketch-store", () => {
  beforeEach(() => {
    clearDemoSketchStore();
  });

  it("upserts and lists sketches per floor", () => {
    expect(listDemoSketches(DEMO_INSPECTION_ID, "user-a")).toEqual([]);
    upsertDemoSketch(DEMO_INSPECTION_ID, "user-a", {
      floorNumber: 0,
      floorLabel: "Ground Floor",
      sketchData: { objects: [{ id: "r1", type: "room" }] },
    });
    const listed = listDemoSketches(DEMO_INSPECTION_ID, "user-a");
    expect(listed).toHaveLength(1);
    expect(listed[0].floorLabel).toBe("Ground Floor");
    expect(listed[0].id).toMatch(/^demo-sketch-/);

    upsertDemoSketch(DEMO_INSPECTION_ID, "user-a", {
      floorNumber: 0,
      sketchData: { objects: [{ id: "r1" }, { id: "r2" }] },
    });
    expect(listDemoSketches(DEMO_INSPECTION_ID, "user-a")[0].sketchData).toEqual({
      objects: [{ id: "r1" }, { id: "r2" }],
    });
  });

  it("keeps each user's plans their own", () => {
    upsertDemoSketch(DEMO_INSPECTION_ID, "user-a", {
      floorNumber: 0,
      backgroundImageUrl: "https://example.test/private-floor-plan.png",
    });
    expect(listDemoSketches(DEMO_INSPECTION_ID, "user-b")).toEqual([]);

    upsertDemoSketch(DEMO_INSPECTION_ID, "user-b", { floorNumber: 0 });
    expect(listDemoSketches(DEMO_INSPECTION_ID, "user-b")[0].backgroundImageUrl).toBeNull();
    expect(listDemoSketches(DEMO_INSPECTION_ID, "user-a")[0].backgroundImageUrl).toBe(
      "https://example.test/private-floor-plan.png",
    );
  });

  it("drops the least recently saved user once the store is full", () => {
    for (let i = 0; i < MAX_DEMO_USERS; i++) {
      upsertDemoSketch(DEMO_INSPECTION_ID, `user-${i}`, { floorNumber: 0 });
    }
    upsertDemoSketch(DEMO_INSPECTION_ID, "user-0", { floorNumber: 1 });
    upsertDemoSketch(DEMO_INSPECTION_ID, "one-more", { floorNumber: 0 });
    expect(listDemoSketches(DEMO_INSPECTION_ID, "user-0")).toHaveLength(2);
    expect(listDemoSketches(DEMO_INSPECTION_ID, "user-1")).toEqual([]);
    expect(listDemoSketches(DEMO_INSPECTION_ID, "one-more")).toHaveLength(1);
  });
});
