/**
 * RoomGraph V1 sync — derive SketchRoom rows from Fabric sketchData.
 *
 * Fabric remains the render SSOT. These rows give every room a stable UUID
 * that EvidencePin / moisture / damage / scope can join to (SKETCH-002).
 *
 * RA-7091: RoomPlan rooms use the same fabricObjectId (`data.id`) so evidence
 * placed inside a LiDAR polygon binds to the same SketchRoom row after save.
 */
import { createHash } from "node:crypto";
import { SKETCH_ROOM_DEPENDENT_RELATIONS } from "./room-dependents";
import { polygonAbsolutePoints } from "./fabric-absolute";
import { isSaneCeilingHeightM } from "./ceiling-height";
import {
  resolvePxPerMetre,
  resolveCeilingHeightM,
  isMeasuredRoom,
  resolveRoomQuantities,
  type RoomGeometryObject,
} from "./room-area-from-geometry";

type Point = { x: number; y: number } | [number, number];

interface FabricObject {
  type?: string;
  left?: number;
  top?: number;
  width?: number;
  height?: number;
  points?: Point[];
  pathOffset?: { x: number; y: number };
  data?: {
    type?: string;
    id?: string;
    label?: string;
    name?: string;
    areaM2?: number;
    materialSlug?: string;
    material?: string;
    waterCategory?: string;
    provenance?: string;
    captureAdapter?: string;
    [k: string]: unknown;
  };
  [k: string]: unknown;
}

interface SketchData {
  objects?: FabricObject[];
  scaleConfig?: { pxPerMetre?: number };
}

export interface RoomGraphNodeInput {
  fabricObjectId: string;
  name: string;
  areaM2: number | null;
  perimeterM: number | null;
  /** Ceiling height (m) from canvas data; null when absent or outside the sane range. */
  heightM: number | null;
  materialSlug: string | null;
  waterCategory: string | null;
  provenance: string;
  /** Present when the room came from RoomPlan / underlay / etc. */
  captureAdapter: string | null;
  geometryJson: FabricObject;
  /** RA-7611 — confirmation lives on SketchRoom, not SketchElement. */
  confirmedAt: Date | null;
  confirmedBy: string | null;
  correctionHistory: unknown;
  originalAreaM2: number | null;
  originalGeometryJson: unknown;
}

export interface EvidenceRoomLink {
  sketchRoomId: string;
  fabricObjectId: string | null;
  roomName: string;
  captureAdapter: string | null;
}

export { MIN_CEILING_HEIGHT_M, MAX_CEILING_HEIGHT_M } from "./ceiling-height";

/** Ceiling height for the SketchRoom row: finite, within 1.8-8 m, else null. */
export function resolveSaneCeilingHeightM(obj: RoomGeometryObject): number | null {
  const h = resolveCeilingHeightM(obj);
  return isSaneCeilingHeightM(h) ? h : null;
}

/** Only new or changed out-of-range heights block a save. */
export function findImplausibleCeilingRooms(
  sketchData: unknown,
  storedSketchData?: unknown,
): string[] {
  const objects = (sketchData as SketchData | null)?.objects;
  if (!Array.isArray(objects)) return [];

  const storedObjects = (storedSketchData as SketchData | null)?.objects;
  const storedHeights = new Map<string, number>();
  if (Array.isArray(storedObjects)) {
    for (const obj of storedObjects) {
      const id = obj?.data?.id;
      if (typeof id !== "string" || !id) continue;
      const height = resolveCeilingHeightM(obj);
      if (height != null) storedHeights.set(id, height);
    }
  }

  const names: string[] = [];
  let roomIndex = 0;
  for (const raw of objects) {
    const obj = raw as FabricObject;
    // Every object the estimate bills as a room: data.type "room" or any
    // measured polygon/polyline (isMeasuredRoom), so none is silently dropped.
    if (!obj?.data) continue;
    if (obj.data.type !== "room" && !isMeasuredRoom(obj as RoomGeometryObject)) continue;
    roomIndex++;
    const h = resolveCeilingHeightM(obj as RoomGeometryObject);
    if (h == null || isSaneCeilingHeightM(h)) continue;
    if (obj.data.id && storedHeights.get(obj.data.id) === h) continue;
    const name =
      (typeof obj.data.label === "string" && obj.data.label.trim()) ||
      (typeof obj.data.name === "string" && obj.data.name.trim()) ||
      `Room ${roomIndex}`;
    names.push(name);
  }
  return names;
}

function xy(p: Point): { x: number; y: number } {
  return Array.isArray(p) ? { x: p[0], y: p[1] } : p;
}



/**
 * Every relation that points at SketchRoom with onDelete: SetNull, so deleting
 * a room that has any of them silently blanks the room link. The one list the
 * delete's own `where` reads (NO_ROOM_DEPENDENTS), so a dependent that arrives
 * between the count read and the delete (RA-8501 review) keeps its room: the
 * delete matches only a room that still has none, and the survivor is detached.
 * partitionStaleRooms sums the same relations from counts.
 */
export const ROOM_DEPENDENT_RELATIONS = SKETCH_ROOM_DEPENDENT_RELATIONS;

/** Prisma `where` fragment: the room has no dependent of any kind. */
export const NO_ROOM_DEPENDENTS = Object.fromEntries(
  ROOM_DEPENDENT_RELATIONS.map((relation) => [relation, { none: {} }]),
);

/** A room that is no longer present in the incoming canvas. */
export interface StaleRoom {
  id: string;
  /**
   * RA-8576: the count of every table that links to this room, keyed by the
   * SketchRoom relation name (room-dependents.ts builds the select from the
   * Prisma model). Every count is summed, so a table added later is counted
   * without editing this file. A missing count is read as 0.
   */
  _count: Record<string, number | undefined>;
}

/**
 * Decide what happens to rooms that vanished from the canvas.
 *
 * WHY THIS IS NOT JUST A DELETE
 * -----------------------------
 * `EvidencePin`, `SketchMoistureReading`, `Hazard`, job `MoistureReading`,
 * `ScopeItem` and `RoomObservation` all reference `SketchRoom` with
 * `onDelete: SetNull`. Deleting a room therefore does not
 * fail and does not cascade -- it silently blanks the room link on evidence
 * that was already captured. The reading survives; the answer to "which room
 * was this taken in" does not.
 *
 * That mattered far more often than "the operator deleted a room", because
 * `resolveFabricObjectId` falls back to hashing an object's array index,
 * position and size when it has no `data.id`. Moving or resizing such a room
 * mints a new id, which made the original row look stale.
 *
 * Scope items count too (RA-8538). They are priced lines, so a blanked room
 * link changes how the report groups them without anyone choosing that.
 *
 * So: a room carrying no evidence is safe to delete. A room carrying evidence
 * is retained and marked detached, keeping the link intact.
 */
export function partitionStaleRooms(stale: StaleRoom[]): {
  deletableIds: string[];
  detachableIds: string[];
} {
  const deletableIds: string[] = [];
  const detachableIds: string[] = [];

  for (const room of stale) {
    // Every count is summed, so a relation added to room-dependents.ts cannot
    // be missed here (RA-8501 review: roomObservations was).
    const dependents = Object.values(room._count ?? {}).reduce<number>(
      (sum, n) => sum + (n ?? 0),
      0,
    );
    if (dependents > 0) {
      detachableIds.push(room.id);
    } else {
      deletableIds.push(room.id);
    }
  }

  return { deletableIds, detachableIds };
}

/** Stable fabric object id — prefer data.id, else hash of geometry. */
export function resolveFabricObjectId(
  obj: FabricObject,
  index: number,
): string {
  const existing = obj.data?.id;
  if (typeof existing === "string" && existing.length > 0) return existing;

  const payload = JSON.stringify({
    i: index,
    t: obj.data?.type,
    p: obj.points ?? null,
    l: obj.left,
    top: obj.top,
    w: obj.width,
    h: obj.height,
  });
  return `fr-${createHash("sha256").update(payload).digest("hex").slice(0, 16)}`;
}

export function extractRoomGraphNodes(
  sketchData: SketchData,
  opts: { pxPerMetre?: number } = {},
): RoomGraphNodeInput[] {
  const objects = sketchData?.objects ?? [];
  const pxPerM =
    typeof opts.pxPerMetre === "number" &&
    Number.isFinite(opts.pxPerMetre) &&
    opts.pxPerMetre > 0
      ? opts.pxPerMetre
      : resolvePxPerMetre(sketchData);

  const rooms: RoomGraphNodeInput[] = [];
  let roomIndex = 0;

  for (let i = 0; i < objects.length; i++) {
    const obj = objects[i];
    if (obj.data?.type !== "room") continue;

    const fabricObjectId = resolveFabricObjectId(obj, i);
    // RA-8237: one resolver for every reader (estimate, extractRooms, this
    // graph and the measurement revision), at this floor's scale.
    const { areaM2, perimeterM } = resolveRoomQuantities(
      obj as RoomGeometryObject,
      pxPerM,
    );

    const name =
      (typeof obj.data.label === "string" && obj.data.label) ||
      (typeof obj.data.name === "string" && obj.data.name) ||
      `Room ${++roomIndex}`;

    const materialSlug =
      (typeof obj.data.materialSlug === "string" && obj.data.materialSlug) ||
      (typeof obj.data.material === "string" && obj.data.material) ||
      null;

    const confirmedAtRaw = obj.data.confirmedAt;
    const confirmedAt =
      typeof confirmedAtRaw === "string" && confirmedAtRaw.length > 0
        ? new Date(confirmedAtRaw)
        : confirmedAtRaw instanceof Date
          ? confirmedAtRaw
          : null;

    rooms.push({
      fabricObjectId,
      name,
      areaM2,
      perimeterM,
      heightM: resolveSaneCeilingHeightM(obj as RoomGeometryObject),
      materialSlug,
      waterCategory:
        typeof obj.data.waterCategory === "string"
          ? obj.data.waterCategory
          : null,
      provenance:
        typeof obj.data.provenance === "string"
          ? obj.data.provenance
          : "operator_measured",
      captureAdapter:
        typeof obj.data.captureAdapter === "string"
          ? obj.data.captureAdapter
          : null,
      geometryJson: obj,
      confirmedAt:
        confirmedAt && !Number.isNaN(confirmedAt.getTime())
          ? confirmedAt
          : null,
      confirmedBy:
        typeof obj.data.confirmedBy === "string" ? obj.data.confirmedBy : null,
      correctionHistory: Array.isArray(obj.data.correctionHistory)
        ? obj.data.correctionHistory
        : null,
      originalAreaM2:
        typeof obj.data.originalAreaM2 === "number"
          ? obj.data.originalAreaM2
          : null,
      originalGeometryJson:
        obj.data.originalPoints != null
          ? {
              points: obj.data.originalPoints,
              label: obj.data.originalLabel ?? null,
            }
          : null,
    });
  }

  return rooms;
}

/**
 * Rewrite room `data.provenance` on a Fabric blob from a server-resolved map.
 * Other objects are left untouched. Used so SketchElement dual-write and the
 * persisted blob cannot keep a client lie after RA-7617 resolution.
 */
export function applyRoomProvenanceToSketchData(
  sketchData: SketchData | Record<string, unknown>,
  provenanceByFabricId: ReadonlyMap<string, string>,
): Record<string, unknown> {
  const objects = Array.isArray(
    (sketchData as SketchData).objects,
  )
    ? ((sketchData as SketchData).objects as FabricObject[])
    : [];
  return {
    ...sketchData,
    objects: objects.map((obj, index) => {
      if (obj.data?.type !== "room") return obj;
      const fabricObjectId = resolveFabricObjectId(obj, index);
      const provenance = provenanceByFabricId.get(fabricObjectId);
      if (!provenance) return obj;
      return {
        ...obj,
        data: { ...obj.data, provenance },
      };
    }),
  };
}

/**
 * Point-in-polygon for assigning evidence pins to a room.
 * Uses Fabric absolute polygon points (pathOffset-aware) so RoomPlan and
 * hand-drawn rooms both hit-test correctly after canvas transforms.
 */
export function findRoomIdAtPoint(
  rooms: Array<{ id: string; geometryJson: unknown }>,
  x: number,
  y: number,
): string | null {
  return resolveEvidenceRoomLink(rooms, x, y)?.sketchRoomId ?? null;
}

/**
 * Scene-space polygon vertices for hit-testing.
 * Prefers live Fabric transforms; falls back to serialized left/top (+ pathOffset).
 */
function roomPolygonScenePoints(
  geo: FabricObject,
): Array<{ x: number; y: number }> | null {
  const hasLiveMatrix =
    typeof (geo as { calcTransformMatrix?: unknown }).calcTransformMatrix ===
    "function";
  if (hasLiveMatrix) {
    const abs = polygonAbsolutePoints(geo);
    if (abs && abs.length >= 3) return abs;
  }

  if (!Array.isArray(geo.points) || geo.points.length < 3) return null;
  const ox = typeof geo.left === "number" ? geo.left : 0;
  const oy = typeof geo.top === "number" ? geo.top : 0;
  const off = geo.pathOffset;
  if (off && typeof off.x === "number" && typeof off.y === "number") {
    return geo.points.map((p) => {
      const c = xy(p);
      return { x: c.x - off.x + ox, y: c.y - off.y + oy };
    });
  }
  return geo.points.map((p) => {
    const c = xy(p);
    return { x: c.x + ox, y: c.y + oy };
  });
}

/**
 * Richer room link for evidence UI — includes display name + capture adapter.
 */
export function resolveEvidenceRoomLink(
  rooms: Array<{
    id: string;
    name?: string | null;
    fabricObjectId?: string | null;
    geometryJson: unknown;
  }>,
  x: number,
  y: number,
): EvidenceRoomLink | null {
  for (const room of rooms) {
    const geo = room.geometryJson as FabricObject | null;
    if (!geo) continue;
    const pts = roomPolygonScenePoints(geo);
    if (!pts || pts.length < 3) continue;
    if (!pointInPolygon(x, y, pts)) continue;

    const data = geo.data;
    return {
      sketchRoomId: room.id,
      fabricObjectId:
        room.fabricObjectId ?? (typeof data?.id === "string" ? data.id : null),
      roomName:
        (typeof room.name === "string" && room.name) ||
        (typeof data?.label === "string" && data.label) ||
        "Room",
      captureAdapter:
        typeof data?.captureAdapter === "string" ? data.captureAdapter : null,
    };
  }
  return null;
}

/** Attach roomName onto evidence pin view models from SketchRoom rows. */
export function attachRoomNamesToPins<
  T extends { sketchRoomId?: string | null },
>(
  pins: T[],
  rooms: Array<{ id: string; name: string }>,
): Array<T & { roomName: string | null }> {
  const byId = new Map(rooms.map((r) => [r.id, r.name]));
  return pins.map((pin) => ({
    ...pin,
    roomName: pin.sketchRoomId ? (byId.get(pin.sketchRoomId) ?? null) : null,
  }));
}

function pointInPolygon(
  x: number,
  y: number,
  pts: Array<{ x: number; y: number }>,
): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i].x;
    const yi = pts[i].y;
    const xj = pts[j].x;
    const yj = pts[j].y;
    const intersect =
      yi > y !== yj > y &&
      x < ((xj - xi) * (y - yi)) / (yj - yi + Number.EPSILON) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}
