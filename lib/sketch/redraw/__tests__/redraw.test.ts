import { describe, expect, it } from "vitest";
import {
  HIDDEN_REFERENCE_OPACITY,
  OUTLINE_OBJECT_ID,
  addRedrawSource,
  outlineObjectData,
  outlineToCanvasPoints,
  readRedrawSources,
  redrawLabelText,
} from "../redraw";
import { extractRooms } from "@/lib/sketch/extract-rooms";
import { extractRoomGraphNodes } from "@/lib/sketch/sync-room-graph";
import { isMeasuredRoom } from "@/lib/sketch/room-area-from-geometry";
import { prepareRoomPlanSceneIngest } from "@/lib/sketch/ingest-roomplan";

const square10m = [
  { x: -5, y: -5 },
  { x: 5, y: -5 },
  { x: 5, y: 5 },
  { x: -5, y: 5 },
];

describe("outline path: building outline -> external-wall polygon", () => {
  it("draws at the floor's real scale, centred on the canvas", () => {
    const pts = outlineToCanvasPoints(square10m, 50, 1000, 800);
    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    expect(Math.max(...xs) - Math.min(...xs)).toBe(500); // 10 m x 50 px/m
    expect((Math.max(...xs) + Math.min(...xs)) / 2).toBe(500);
    expect((Math.max(...ys) + Math.min(...ys)) / 2).toBe(400);
  });

  it("flips north to the top of the canvas", () => {
    const pts = outlineToCanvasPoints(
      [
        { x: 0, y: 0 },
        { x: 0, y: 10 },
        { x: 1, y: 0 },
      ],
      10,
      200,
      200,
    );
    // The northern point (y: 10 m) is higher on screen (smaller canvas y).
    expect(pts[1].y).toBeLessThan(pts[0].y);
  });

  it("refuses degenerate input", () => {
    expect(outlineToCanvasPoints(square10m.slice(0, 2), 50, 100, 100)).toEqual([]);
    expect(outlineToCanvasPoints(square10m, 0, 100, 100)).toEqual([]);
  });

  it("is never a room: no SketchRoom row and no billed area, even once confirmed", () => {
    const pts = outlineToCanvasPoints(square10m, 50, 1000, 800);
    const outline = {
      type: "polygon",
      points: pts,
      data: outlineObjectData("Building outline from OpenStreetMap, 17/12/2026, not surveyed", "© OpenStreetMap contributors"),
    };
    expect(outline.data.id).toBe(OUTLINE_OBJECT_ID);
    const confirmed = { ...outline, data: { ...outline.data, provenance: "operator_measured" } };
    expect(isMeasuredRoom(confirmed as never)).toBe(false);
    const sketch = { objects: [outline, confirmed], pxPerMetre: 50 };
    expect(extractRooms(sketch as never)).toEqual([]);
    expect(extractRoomGraphNodes(sketch as never)).toEqual([]);
  });
});

describe("phone-scan path: RoomPlan -> native rooms", () => {
  it("produces rooms that the normal save turns into SketchRoom rows", () => {
    const scene = prepareRoomPlanSceneIngest({
      rooms: [
        {
          category: "Kitchen",
          floorPolygon: [
            { x: 0, z: 0 },
            { x: 4, z: 0 },
            { x: 4, z: 3 },
            { x: 0, z: 3 },
          ],
        },
      ],
    } as never);
    expect(scene.rooms).toHaveLength(1);
    expect(scene.rooms[0].data.type).toBe("room");
    const nodes = extractRoomGraphNodes({ objects: scene.rooms } as never);
    expect(nodes).toHaveLength(1);
    expect(nodes[0].fabricObjectId).toBe(scene.rooms[0].data.id);
  });
});

describe("plan label: 'redrawn by RestoreAssist' with required credits", () => {
  it("names each source once and carries the outline's attribution", () => {
    let sources = addRedrawSource([], {
      kind: "outline",
      providerName: "OpenStreetMap",
      attribution: "© OpenStreetMap contributors",
    });
    sources = addRedrawSource(sources, { kind: "phone_scan" });
    sources = addRedrawSource(sources, { kind: "phone_scan" });
    sources = addRedrawSource(sources, { kind: "homeowner_plan" });
    expect(redrawLabelText(sources)).toBe(
      "Redrawn by RestoreAssist from: building outline (OpenStreetMap), phone scan, homeowner's plan. © OpenStreetMap contributors",
    );
  });

  it("replaces an earlier outline source rather than listing two", () => {
    const a = addRedrawSource([], { kind: "outline", providerName: "OpenStreetMap", attribution: "© OpenStreetMap contributors" });
    const b = addRedrawSource(a, { kind: "outline", providerName: "LINZ", attribution: "Sourced from the LINZ Data Service: NZ Building Outlines" });
    expect(b).toHaveLength(1);
    expect(redrawLabelText(b)).toContain("LINZ");
  });

  it("reads back stored sources and ignores junk", () => {
    expect(
      readRedrawSources({
        sources: [{ kind: "phone_scan" }, { kind: "outline" }, { kind: "evil" }, null],
      }),
    ).toEqual([{ kind: "phone_scan" }]);
    expect(readRedrawSources(undefined)).toEqual([]);
  });

  it("hides the source image after a redraw", () => {
    expect(HIDDEN_REFERENCE_OPACITY).toBe(0);
  });
});
