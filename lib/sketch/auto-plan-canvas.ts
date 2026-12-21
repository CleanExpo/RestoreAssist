/**
 * Bridge from an auto layout (metres) to what the sketch canvas places.
 *
 * The canvas builds each room through the same `describeToolObject("room")`
 * factory the Room tool uses, and each door through the same opening factory
 * the Door tool uses, so an auto-built plan is indistinguishable from a
 * hand-drawn one: it saves, syncs to SketchRoom, bills and reports the same.
 * This module only supplies positions, names and the extra room facts.
 */
import type { OverlayViewport } from "./overlay-viewport";
import { DOCK_ZOOM_MAX, DOCK_ZOOM_MIN } from "./dock-zoom";
import {
  placedRoomCorners,
  type AutoLayoutResult,
  type RectEdge,
} from "./auto-layout";

export interface AutoPlanRoomSpec {
  /** Stable key linking a room to its openings before canvas ids exist. */
  key: string;
  name: string;
  /** Corners in metres, wound TL, TR, BR, BL (edge n runs corner n → n+1). */
  cornersM: { x: number; y: number }[];
  /** Merged onto the room's `data` after the factory builds it. */
  data: Record<string, unknown>;
}

export interface AutoPlanOpeningSpec {
  roomKey: string;
  edgeIndex: RectEdge;
  /** 0..1 along the edge. */
  t: number;
  /** "door" draws a door leaf; "missing" is a plain gap. */
  tool: "door" | "missing";
  widthM: number;
}

export interface AutoPlanSpec {
  rooms: AutoPlanRoomSpec[];
  openings: AutoPlanOpeningSpec[];
}

/** Turn a layout into canvas placement instructions, offset by `originM`. */
export function autoPlanSpec(
  layout: AutoLayoutResult,
  originM: { x: number; y: number } = { x: 1, y: 1 },
  stamp: string = Date.now().toString(36),
): AutoPlanSpec {
  const keyOf = (index: number) => `auto-${stamp}-${index}`;
  const rooms: AutoPlanRoomSpec[] = layout.rooms.map((room) => ({
    key: keyOf(room.index),
    name: room.name,
    cornersM: placedRoomCorners(room).map((p) => ({
      x: p.x + originM.x,
      y: p.y + originM.y,
    })),
    data: {
      // Typed sizes stick: dragging moves the room, it cannot stretch it.
      dimLocked: true,
      ceilingHeightM: room.heightM,
      ceilingHeightAssumed: room.heightAssumed,
      roomZone: room.zone,
      autoLayout: true,
      ...(room.shapeAssumed ? { shapeAssumed: true } : {}),
    },
  }));

  const openings: AutoPlanOpeningSpec[] = [];
  for (const o of layout.openings) {
    openings.push({
      roomKey: keyOf(o.hostIndex),
      edgeIndex: o.hostEdge,
      t: o.t,
      tool: o.kind === "door" ? "door" : "missing",
      widthM: o.widthM,
    });
    if (o.pair) {
      openings.push({
        roomKey: keyOf(o.otherIndex),
        edgeIndex: o.pair.edge,
        t: o.pair.t,
        tool: "missing",
        widthM: o.widthM,
      });
    }
  }
  return { rooms, openings };
}

/**
 * Zoom and pan that fit a scene rectangle (canvas px) inside the visible
 * canvas with a margin, clamped to the dock's zoom limits.
 */
export function fitViewportToBounds(
  bounds: { minX: number; minY: number; maxX: number; maxY: number },
  canvasWidth: number,
  canvasHeight: number,
  marginPx = 48,
): OverlayViewport {
  const w = Math.max(1, bounds.maxX - bounds.minX);
  const h = Math.max(1, bounds.maxY - bounds.minY);
  const availW = Math.max(1, canvasWidth - marginPx * 2);
  const availH = Math.max(1, canvasHeight - marginPx * 2);
  const zoom = Math.min(
    DOCK_ZOOM_MAX,
    Math.max(DOCK_ZOOM_MIN, Math.min(availW / w, availH / h)),
  );
  const cx = (bounds.minX + bounds.maxX) / 2;
  const cy = (bounds.minY + bounds.maxY) / 2;
  return {
    zoom,
    panX: canvasWidth / 2 - cx * zoom,
    panY: canvasHeight / 2 - cy * zoom,
  };
}
