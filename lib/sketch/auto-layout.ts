/**
 * Auto floor plan: arrange measured rooms into a believable ANZ house plan.
 *
 * The technician supplies names and sizes (typed, dictated, or from the
 * room list). This module decides only WHERE rooms sit and where the doors
 * go. It never changes a size: every room keeps exactly the length and width
 * it was given, so the area that reaches scope is the area that was entered.
 *
 * Layout model (a single-storey ANZ plan, hallway spine):
 *
 *   ┌────────┬─────────┬─────────┬──────────────┬──────────┐
 *   │ Garage │ Laundry │ Kitchen │ Dining/Lounge│ Alfresco │  front band
 *   ├────────┴─────────┴─────────┴──────────────┴──────────┤
 *   │ Hallway                                              │  spine
 *   ├────────┬─────────┬─────────┬──────────┬──────────────┤
 *   │ Master │ Ensuite │ Bed 2   │ Bathroom │ Bed 3        │  private band
 *   └────────┴─────────┴─────────┴──────────┴──────────────┘
 *
 * Front-band rooms hang from the spine's top edge and private-band rooms from
 * its bottom edge, so neighbours share real walls. Without a hallway the two
 * bands meet directly. Positions are a starting point the technician drags;
 * sizes are what they measured.
 *
 * Pure and deterministic: the same list always gives the same plan.
 */
import type { ParsedRoom, RoomZone } from "./room-list-parser";

/** Typical ANZ residential ceiling, used only when none was entered. */
export const DEFAULT_CEILING_HEIGHT_M = 2.4;
export const DOOR_WIDTH_M = 0.82;
/** A cased opening from the hallway into the living area. */
const HALL_OPENING_M = 1.2;
/** Widest open-plan gap between two living rooms. */
const MAX_OPEN_GAP_M = 2.4;
/** Shortest shared wall that can take a door (door plus jambs). */
const MIN_DOOR_WALL_M = 1.0;
const EPS = 1e-6;

export interface PlacedRoom {
  /** Index into the input list, so callers can map back. */
  index: number;
  name: string;
  zone: RoomZone;
  /** Top-left corner, metres. */
  x: number;
  y: number;
  /** Extent along x and y, metres (the input sides, possibly rotated). */
  w: number;
  d: number;
  lengthM: number;
  widthM: number;
  heightM: number;
  heightAssumed: boolean;
  shapeAssumed: boolean;
  areaM2: number;
  band: "front" | "spine" | "private";
}

/** Rectangle edge, numbered as the room polygon is wound: TL→TR→BR→BL. */
export type RectEdge = 0 | 1 | 2 | 3;

export interface PlannedOpening {
  /** Room that hosts the opening on one of its edges. */
  hostIndex: number;
  hostEdge: RectEdge;
  /** The room on the other side. */
  otherIndex: number;
  kind: "door" | "opening";
  /** Position of the opening centre along the host edge, 0..1. */
  t: number;
  widthM: number;
  reason: "circulation" | "ensuite" | "open-plan" | "service" | "outdoor" | "reachability";
  /**
   * The same gap seen from the neighbour's side. Both rooms draw the shared
   * wall, so the neighbour's wall needs a matching gap or the door would be
   * drawn over a solid line.
   */
  pair: { edge: RectEdge; t: number } | null;
}

export interface AutoLayoutResult {
  rooms: PlacedRoom[];
  openings: PlannedOpening[];
  /** Overall footprint, metres. */
  widthM: number;
  depthM: number;
  totalAreaM2: number;
  /** Rooms that had no entered ceiling height and took the default. */
  heightsAssumed: number;
  /** Indoor rooms left with no sensible door; the technician adds one. */
  noAccess: string[];
}

export interface AutoLayoutOptions {
  defaultHeightM?: number;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Wall positions keep millimetre precision on long walls. */
function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/** Order within the front band: service, laundry, kitchen, dining, living, outdoor. */
function frontRank(room: ParsedRoom): number {
  const n = room.name.toLowerCase();
  if (room.zone === "circulation") return 0;
  if (room.zone === "service") return 1;
  if (/laundry|ldry/.test(n)) return 2;
  if (room.zone === "kitchen") return /pantry|scullery/.test(n) ? 3 : 4;
  if (/dining|meals/.test(n)) return 5;
  if (/family/.test(n)) return 6;
  if (/living|lounge|sitting/.test(n)) return 7;
  if (room.zone === "living") return 8;
  if (room.zone === "other") return 9;
  if (room.zone === "outdoor") return 10;
  return 9;
}

function isMaster(room: ParsedRoom): boolean {
  return /master|main bed|mbr|bed(room)?\s*1\b/i.test(room.name);
}

function isEnsuite(room: ParsedRoom): boolean {
  return /ensuite|en-suite|en suite/i.test(room.name);
}

function isLaundry(room: ParsedRoom): boolean {
  return /laundry|ldry/i.test(room.name);
}

/**
 * Private band order: master, its ensuite, then bedrooms with shared
 * bathrooms and toilets slotted between them, study or office at the end.
 */
function orderPrivate(rooms: ParsedRoom[]): ParsedRoom[] {
  const sleep = rooms.filter((r) => r.zone === "sleep" && !/study|office/i.test(r.name));
  const studies = rooms.filter((r) => r.zone === "sleep" && /study|office/i.test(r.name));
  const ensuites = rooms.filter((r) => r.zone === "wet" && isEnsuite(r));
  const baths = rooms.filter((r) => r.zone === "wet" && !isEnsuite(r));

  const masterIdx = sleep.findIndex(isMaster);
  if (masterIdx > 0) sleep.unshift(...sleep.splice(masterIdx, 1));

  const out: ParsedRoom[] = [];
  const ensuiteQueue = [...ensuites];
  const bathQueue = [...baths];
  sleep.forEach((bed, i) => {
    out.push(bed);
    if (i === 0 && ensuiteQueue.length) out.push(ensuiteQueue.shift()!);
    else if (i >= 1 && bathQueue.length) out.push(bathQueue.shift()!);
  });
  out.push(...ensuiteQueue, ...bathQueue, ...studies);
  return out;
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * Pick each room's depth (the side running away from the spine) so the band
 * reads as one tidy row: the side closest to the band's typical depth.
 */
function orient(room: ParsedRoom, targetDepth: number): { w: number; d: number } {
  const a = room.lengthM;
  const b = room.widthM;
  return Math.abs(b - targetDepth) <= Math.abs(a - targetDepth)
    ? { w: a, d: b }
    : { w: b, d: a };
}

function bandTargetDepth(rooms: ParsedRoom[]): number {
  const habitable = rooms.filter((r) => r.zone !== "wet" && r.zone !== "outdoor");
  const pool = habitable.length ? habitable : rooms;
  return median(pool.map((r) => Math.max(r.lengthM, r.widthM)));
}

/** Split rooms into front band, spine and private band. */
function assignBands(rooms: ParsedRoom[]): {
  front: ParsedRoom[];
  spine: ParsedRoom | null;
  privateBand: ParsedRoom[];
} {
  const circulation = rooms.filter((r) => r.zone === "circulation");
  // The longest hallway is the spine; entries and other halls sit up front.
  const spine =
    [...circulation].sort(
      (a, b) => Math.max(b.lengthM, b.widthM) - Math.max(a.lengthM, a.widthM),
    )[0] ?? null;

  const front: ParsedRoom[] = [];
  const privateBand: ParsedRoom[] = [];
  for (const r of rooms) {
    if (r === spine) continue;
    if (r.zone === "sleep") privateBand.push(r);
    else if (r.zone === "wet" && !isLaundry(r)) privateBand.push(r);
    else front.push(r);
  }

  // With no bedrooms at all, wet rooms join the front band.
  if (!privateBand.some((r) => r.zone === "sleep")) {
    front.push(...privateBand.splice(0));
  }

  front.sort((a, b) => frontRank(a) - frontRank(b));
  const ordered = orderPrivate(privateBand);

  // Rooms with no clear home balance the bands: move "other" rooms from a
  // much longer front band to the private band's end.
  const span = (list: ParsedRoom[], depth: number) =>
    list.reduce((s, r) => s + orient(r, depth).w, 0);
  const fd = bandTargetDepth(front);
  const pd = bandTargetDepth(ordered);
  while (span(front, fd) > span(ordered, pd) * 1.6) {
    const i = front.findIndex((r) => r.zone === "other");
    if (i < 0) break;
    ordered.push(front.splice(i, 1)[0]);
  }

  return { front, spine, privateBand: ordered };
}

function overlap(a0: number, a1: number, b0: number, b1: number): [number, number] | null {
  const lo = Math.max(a0, b0);
  const hi = Math.min(a1, b1);
  return hi - lo > EPS ? [lo, hi] : null;
}

interface SharedWall {
  a: number;
  b: number;
  /** Edge of room a that touches room b. */
  edgeA: RectEdge;
  /** Shared span along that edge, in metres from the edge's start corner. */
  from: number;
  to: number;
  lengthM: number;
}

/** Walls two placed rooms share, measured along room a's edge. */
function sharedWall(ra: PlacedRoom, rb: PlacedRoom): SharedWall | null {
  const near = (p: number, q: number) => Math.abs(p - q) < 1e-3;
  // a's right edge (edge 1, runs top→bottom) against b's left.
  if (near(ra.x + ra.w, rb.x)) {
    const o = overlap(ra.y, ra.y + ra.d, rb.y, rb.y + rb.d);
    if (o) return { a: ra.index, b: rb.index, edgeA: 1, from: o[0] - ra.y, to: o[1] - ra.y, lengthM: o[1] - o[0] };
  }
  // a's left edge (edge 3, runs bottom→top) against b's right.
  if (near(ra.x, rb.x + rb.w)) {
    const o = overlap(ra.y, ra.y + ra.d, rb.y, rb.y + rb.d);
    if (o) return { a: ra.index, b: rb.index, edgeA: 3, from: ra.y + ra.d - o[1], to: ra.y + ra.d - o[0], lengthM: o[1] - o[0] };
  }
  // a's bottom edge (edge 2, runs right→left) against b's top.
  if (near(ra.y + ra.d, rb.y)) {
    const o = overlap(ra.x, ra.x + ra.w, rb.x, rb.x + rb.w);
    if (o) return { a: ra.index, b: rb.index, edgeA: 2, from: ra.x + ra.w - o[1], to: ra.x + ra.w - o[0], lengthM: o[1] - o[0] };
  }
  // a's top edge (edge 0, runs left→right) against b's bottom.
  if (near(ra.y, rb.y + rb.d)) {
    const o = overlap(ra.x, ra.x + ra.w, rb.x, rb.x + rb.w);
    if (o) return { a: ra.index, b: rb.index, edgeA: 0, from: o[0] - ra.x, to: o[1] - ra.x, lengthM: o[1] - o[0] };
  }
  return null;
}

function edgeLength(room: PlacedRoom, edge: RectEdge): number {
  return edge === 0 || edge === 2 ? room.w : room.d;
}

type Link = {
  kind: "door" | "opening";
  reason: PlannedOpening["reason"];
  /** Fixed gap width; otherwise a door, or an open-plan gap sized to the wall. */
  widthM?: number;
} | null;

/** Should these two neighbours be joined, and how? */
function linkFor(a: PlacedRoom, b: PlacedRoom): Link {
  const zones = new Set([a.zone, b.zone]);
  const has = (z: RoomZone) => zones.has(z);
  const either = (f: (r: PlacedRoom) => boolean) => f(a) || f(b);
  const ensuite = (r: PlacedRoom) => /ensuite|en-suite|en suite/i.test(r.name);
  const laundry = (r: PlacedRoom) => /laundry|ldry/i.test(r.name);

  if (has("circulation")) {
    // A hallway serves the rooms off it, but not outdoors, not an ensuite
    // (that opens from its bedroom only), and not each open-plan living room
    // separately: the hall opens into the living area once (see below).
    if (has("outdoor") || either(ensuite)) return null;
    if (has("living") || has("kitchen")) return null;
    return { kind: "door", reason: "circulation" };
  }
  if (either(ensuite)) {
    // An ensuite belongs to the bedroom placed just before it (to its left),
    // and opens from that bedroom only.
    const suite = ensuite(a) ? a : b;
    const bed = suite === a ? b : a;
    const owns = bed.zone === "sleep" && Math.abs(bed.x + bed.w - suite.x) < 1e-3;
    return owns ? { kind: "door", reason: "ensuite" } : null;
  }
  const open = (r: PlacedRoom) => r.zone === "living" || r.zone === "kitchen";
  if (open(a) && open(b)) return { kind: "opening", reason: "open-plan" };
  if (has("outdoor") && (has("living") || has("kitchen"))) {
    return { kind: "door", reason: "outdoor" };
  }
  if (either(laundry) && (has("kitchen") || has("service"))) {
    return { kind: "door", reason: "service" };
  }
  return null;
}

function openingFor(
  host: PlacedRoom,
  other: PlacedRoom,
  wall: SharedWall,
  link: NonNullable<Link>,
): PlannedOpening | null {
  if (wall.lengthM < MIN_DOOR_WALL_M) return null;
  const widthM =
    link.widthM != null
      ? Math.min(link.widthM, round2(wall.lengthM * 0.8))
      : link.kind === "door"
        ? DOOR_WIDTH_M
        : round2(Math.min(MAX_OPEN_GAP_M, wall.lengthM * 0.8));
  const edgeLen = edgeLength(host, wall.edgeA);
  // Doors sit near the end of the shared wall closest to the spine's start
  // (where people walk in); open-plan gaps sit centred.
  const centre =
    link.kind === "door"
      ? wall.from + Math.min(wall.lengthM / 2, 0.15 + DOOR_WIDTH_M / 2 + 0.1)
      : (wall.from + wall.to) / 2;
  const t = round4(centre / edgeLen);
  const point = edgePoint(host, wall.edgeA, t);
  const back = sharedWall(other, host);
  const pair = back
    ? { edge: back.edgeA, t: round4(edgeParam(other, back.edgeA, point)) }
    : null;
  return {
    hostIndex: host.index,
    hostEdge: wall.edgeA,
    otherIndex: other.index,
    kind: link.kind,
    t,
    widthM,
    reason: link.reason,
    pair,
  };
}

/** Point at parameter t along a room edge (edges wound TL→TR→BR→BL). */
function edgePoint(room: PlacedRoom, edge: RectEdge, t: number): { x: number; y: number } {
  const c = placedRoomCorners(room);
  const a = c[edge];
  const b = c[(edge + 1) % 4];
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

/** Parameter of a point projected onto a room edge, 0..1. */
function edgeParam(room: PlacedRoom, edge: RectEdge, p: { x: number; y: number }): number {
  const c = placedRoomCorners(room);
  const a = c[edge];
  const b = c[(edge + 1) % 4];
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  if (len2 < EPS) return 0.5;
  return Math.min(1, Math.max(0, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
}

/**
 * When a room has no natural door, which neighbour may it open into? Never
 * through a bathroom, toilet or laundry, and never via an outdoor area.
 */
function fallbackRank(neighbour: PlacedRoom): number {
  switch (neighbour.zone) {
    case "circulation":
      return 0;
    case "living":
    case "kitchen":
    case "other":
      return 1;
    case "service":
      return 2;
    case "sleep":
      return 3;
    default:
      return Infinity;
  }
}

/** Lay out rooms and plan the doors between them. */
export function autoLayoutRooms(
  input: ParsedRoom[],
  options: AutoLayoutOptions = {},
): AutoLayoutResult {
  const defaultH = options.defaultHeightM ?? DEFAULT_CEILING_HEIGHT_M;
  const indexOf = new Map(input.map((r, i) => [r, i] as const));
  const { front, spine, privateBand } = assignBands(input);

  const place = (
    r: ParsedRoom,
    x: number,
    y: number,
    w: number,
    d: number,
    band: PlacedRoom["band"],
  ): PlacedRoom => ({
    index: indexOf.get(r)!,
    name: r.name,
    zone: r.zone,
    x: round2(x),
    y: round2(y),
    w,
    d,
    lengthM: r.lengthM,
    widthM: r.widthM,
    heightM: r.heightM ?? defaultH,
    heightAssumed: r.heightM == null,
    shapeAssumed: r.shapeAssumed,
    areaM2: round2(r.lengthM * r.widthM),
    band,
  });

  const placed: PlacedRoom[] = [];

  // Spine runs along x; its short side is its depth.
  let spineDepth = 0;
  if (spine) {
    const w = Math.max(spine.lengthM, spine.widthM);
    spineDepth = Math.min(spine.lengthM, spine.widthM);
    placed.push(place(spine, 0, 0, w, spineDepth, "spine"));
  }

  const fd = bandTargetDepth(front);
  const pd = bandTargetDepth(privateBand);
  const frontDims = front.map((r) => orient(r, fd));
  const privateDims = privateBand.map((r) => orient(r, pd));
  const frontSpan = frontDims.reduce((s, o) => s + o.w, 0);
  const privateSpan = privateDims.reduce((s, o) => s + o.w, 0);

  // Centre each wing on the hallway (or the shorter wing on the longer), so a
  // wing longer than the hall still has rooms at both ends touching it.
  const axis = spine
    ? Math.max(spine.lengthM, spine.widthM) / 2
    : Math.max(frontSpan, privateSpan) / 2;

  let x = axis - frontSpan / 2;
  front.forEach((r, i) => {
    const { w, d } = frontDims[i];
    placed.push(place(r, x, -d, w, d, "front"));
    x += w;
  });

  x = axis - privateSpan / 2;
  privateBand.forEach((r, i) => {
    const { w, d } = privateDims[i];
    placed.push(place(r, x, spineDepth, w, d, "private"));
    x += w;
  });

  // Shift so the plan starts at (0, 0).
  const minX = Math.min(...placed.map((p) => p.x));
  const minY = Math.min(...placed.map((p) => p.y));
  for (const p of placed) {
    p.x = round2(p.x - minX);
    p.y = round2(p.y - minY);
  }
  placed.sort((a, b) => a.index - b.index);

  // ── Doors and open-plan gaps ──
  const byIndex = new Map(placed.map((p) => [p.index, p] as const));
  const openings: PlannedOpening[] = [];
  const joined = new Set<string>();
  const key = (a: number, b: number) => (a < b ? `${a}:${b}` : `${b}:${a}`);
  const adjacency = new Map<number, Array<{ other: number; wall: SharedWall }>>();

  for (const a of placed) {
    for (const b of placed) {
      if (a.index === b.index) continue;
      const wall = sharedWall(a, b);
      if (!wall) continue;
      const list = adjacency.get(a.index) ?? [];
      list.push({ other: b.index, wall });
      adjacency.set(a.index, list);
    }
  }

  // The host room is the one a door swings into. Internal doors swing into
  // the room, never into the hallway; otherwise the smaller room hosts it
  // (ensuite, laundry). Ties go to the lower index for determinism.
  const hostOf = (a: PlacedRoom, b: PlacedRoom) => {
    if (a.zone === "circulation" && b.zone !== "circulation") return b;
    if (b.zone === "circulation" && a.zone !== "circulation") return a;
    return a.areaM2 < b.areaM2 || (a.areaM2 === b.areaM2 && a.index < b.index) ? a : b;
  };

  const addLink = (a: PlacedRoom, b: PlacedRoom, link: NonNullable<Link>) => {
    const k = key(a.index, b.index);
    if (joined.has(k)) return false;
    const host = hostOf(a, b);
    const other = host === a ? b : a;
    const wall = adjacency.get(host.index)?.find((e) => e.other === other.index)?.wall;
    if (!wall) return false;
    const op = openingFor(host, other, wall, link);
    if (!op) return false;
    openings.push(op);
    joined.add(k);
    return true;
  };

  for (const a of placed) {
    for (const { other } of adjacency.get(a.index) ?? []) {
      if (other < a.index) continue;
      const b = byIndex.get(other)!;
      const link = linkFor(a, b);
      if (link) addLink(a, b, link);
    }
  }

  // The hallway opens into the open-plan living area once, through the
  // living or kitchen room it shares the longest wall with.
  for (const hall of placed.filter((p) => p.zone === "circulation")) {
    const living = (adjacency.get(hall.index) ?? [])
      .filter((e) => {
        const z = byIndex.get(e.other)!.zone;
        return z === "living" || z === "kitchen";
      })
      .sort((e1, e2) => e2.wall.lengthM - e1.wall.lengthM)[0];
    if (living) {
      addLink(hall, byIndex.get(living.other)!, {
        kind: "opening",
        reason: "circulation",
        widthM: HALL_OPENING_M,
      });
    }
  }

  // Every room must be reachable. Walk from the spine (or the first living
  // room) and give any room left out a door to a reachable neighbour.
  const start =
    placed.find((p) => p.band === "spine") ??
    placed.find((p) => p.zone === "living" || p.zone === "kitchen") ??
    placed[0];
  if (start) {
    const reached = new Set<number>([start.index]);
    const neighbours = (i: number) =>
      openings
        .filter((o) => o.hostIndex === i || o.otherIndex === i)
        .map((o) => (o.hostIndex === i ? o.otherIndex : o.hostIndex));
    const grow = () => {
      const queue = [...reached];
      while (queue.length) {
        const i = queue.shift()!;
        for (const n of neighbours(i)) {
          if (!reached.has(n)) {
            reached.add(n);
            queue.push(n);
          }
        }
      }
    };
    grow();
    let progress = true;
    while (progress && reached.size < placed.length) {
      progress = false;
      for (const p of placed) {
        if (reached.has(p.index) || p.zone === "outdoor") continue;
        const candidates = (adjacency.get(p.index) ?? [])
          .filter((e) => reached.has(e.other))
          .filter((e) => fallbackRank(byIndex.get(e.other)!) < Infinity)
          .sort(
            (e1, e2) =>
              fallbackRank(byIndex.get(e1.other)!) -
                fallbackRank(byIndex.get(e2.other)!) ||
              e2.wall.lengthM - e1.wall.lengthM,
          );
        for (const c of candidates) {
          if (addLink(p, byIndex.get(c.other)!, { kind: "door", reason: "reachability" })) {
            reached.add(p.index);
            grow();
            progress = true;
            break;
          }
        }
      }
    }
  }

  const connected = new Set(openings.flatMap((o) => [o.hostIndex, o.otherIndex]));
  const noAccess =
    placed.length > 1
      ? placed
          .filter((p) => p.zone !== "outdoor" && !connected.has(p.index))
          .map((p) => p.name)
      : [];

  const widthM = round2(Math.max(...placed.map((p) => p.x + p.w)));
  const depthM = round2(Math.max(...placed.map((p) => p.y + p.d)));
  return {
    rooms: placed,
    openings,
    widthM,
    depthM,
    totalAreaM2: round2(placed.reduce((s, p) => s + p.areaM2, 0)),
    heightsAssumed: placed.filter((p) => p.heightAssumed).length,
    noAccess,
  };
}

/** Rectangle corners in polygon winding order: TL, TR, BR, BL (metres). */
export function placedRoomCorners(room: PlacedRoom): { x: number; y: number }[] {
  return [
    { x: room.x, y: room.y },
    { x: room.x + room.w, y: room.y },
    { x: room.x + room.w, y: room.y + room.d },
    { x: room.x, y: room.y + room.d },
  ];
}

/** The wall segment an opening removes, in metres (for previews). */
export function openingSegment(
  room: PlacedRoom,
  edge: RectEdge,
  t: number,
  widthM: number,
): { a: { x: number; y: number }; b: { x: number; y: number } } {
  const c = placedRoomCorners(room);
  const p = c[edge];
  const q = c[(edge + 1) % 4];
  const len = Math.hypot(q.x - p.x, q.y - p.y) || 1;
  const ux = (q.x - p.x) / len;
  const uy = (q.y - p.y) / len;
  const mx = p.x + (q.x - p.x) * t;
  const my = p.y + (q.y - p.y) * t;
  const h = widthM / 2;
  return { a: { x: mx - ux * h, y: my - uy * h }, b: { x: mx + ux * h, y: my + uy * h } };
}
