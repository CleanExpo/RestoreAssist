import { describe, it, expect } from "vitest";
import { parseRoomList } from "@/lib/sketch/room-list-parser";
import { autoLayoutRooms } from "@/lib/sketch/auto-layout";
import { autoPlanSpec, fitViewportToBounds } from "@/lib/sketch/auto-plan-canvas";
import { DOCK_ZOOM_MAX, DOCK_ZOOM_MIN } from "@/lib/sketch/dock-zoom";

const layout = autoLayoutRooms(
  parseRoomList("Hall 8x1.2, Lounge 5x4, Kitchen 4x3, Bed 1 3.6x3.2, Bath 2.4x2").rooms,
);

describe("autoPlanSpec", () => {
  it("offsets every room by the origin and keeps its size", () => {
    const spec = autoPlanSpec(layout, { x: 2, y: 3 }, "t");
    expect(spec.rooms).toHaveLength(layout.rooms.length);
    for (const [i, room] of spec.rooms.entries()) {
      const placed = layout.rooms[i];
      expect(room.cornersM[0]).toEqual({ x: placed.x + 2, y: placed.y + 3 });
      expect(room.cornersM[2].x - room.cornersM[0].x).toBeCloseTo(placed.w, 6);
    }
  });

  it("locks typed sizes and records the ceiling height", () => {
    const spec = autoPlanSpec(layout, undefined, "t");
    expect(spec.rooms[0].data).toMatchObject({
      dimLocked: true,
      autoLayout: true,
      ceilingHeightM: 2.4,
      ceilingHeightAssumed: true,
    });
  });

  it("emits a door plus a matching gap on the neighbour for each door", () => {
    const spec = autoPlanSpec(layout, undefined, "t");
    const doors = layout.openings.filter((o) => o.kind === "door").length;
    expect(spec.openings.filter((o) => o.tool === "door")).toHaveLength(doors);
    expect(spec.openings).toHaveLength(layout.openings.length * 2);
    const keys = new Set(spec.rooms.map((r) => r.key));
    expect(spec.openings.every((o) => keys.has(o.roomKey))).toBe(true);
  });
});

describe("fitViewportToBounds", () => {
  it("centres the plan in the canvas", () => {
    const v = fitViewportToBounds({ minX: 100, minY: 100, maxX: 300, maxY: 200 }, 800, 600, 0);
    const cx = 200 * v.zoom + v.panX;
    const cy = 150 * v.zoom + v.panY;
    expect(cx).toBeCloseTo(400, 6);
    expect(cy).toBeCloseTo(300, 6);
  });

  it("never zooms past the dock limits", () => {
    expect(fitViewportToBounds({ minX: 0, minY: 0, maxX: 1, maxY: 1 }, 800, 600).zoom).toBe(DOCK_ZOOM_MAX);
    expect(fitViewportToBounds({ minX: 0, minY: 0, maxX: 1e6, maxY: 1e6 }, 800, 600).zoom).toBe(DOCK_ZOOM_MIN);
  });
});
