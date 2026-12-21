import { describe, it, expect } from "vitest";
import { parseRoomList } from "@/lib/sketch/room-list-parser";
import {
  autoLayoutRooms,
  DEFAULT_CEILING_HEIGHT_M,
  placedRoomCorners,
  type PlacedRoom,
} from "@/lib/sketch/auto-layout";

const HOUSE = `
Garage 6x6
Laundry 2.4x1.8
Kitchen 4.2x3.6
Dining 3.6x3.6
Lounge 5x4.5 h2.7
Alfresco 4x3.5
Hallway 12x1.2
Master 4.2x3.6
Ensuite 2.4x1.8
Bed 2 3x3
Bathroom 2.7x2.1
Bed 3 3x3.2
`;

function layout(text: string) {
  return autoLayoutRooms(parseRoomList(text).rooms);
}

function byName(rooms: PlacedRoom[], name: string): PlacedRoom {
  const r = rooms.find((p) => p.name === name);
  if (!r) throw new Error(`no room ${name}`);
  return r;
}

function overlaps(a: PlacedRoom, b: PlacedRoom): boolean {
  return (
    a.x < b.x + b.w - 1e-6 &&
    b.x < a.x + a.w - 1e-6 &&
    a.y < b.y + b.d - 1e-6 &&
    b.y < a.y + a.d - 1e-6
  );
}

describe("autoLayoutRooms", () => {
  it("never changes a room's size or area", () => {
    const { rooms } = layout(HOUSE);
    const parsed = parseRoomList(HOUSE).rooms;
    for (const p of rooms) {
      const src = parsed[p.index];
      expect([p.w, p.d].sort()).toEqual([src.lengthM, src.widthM].sort());
      expect(p.areaM2).toBeCloseTo(src.lengthM * src.widthM, 2);
    }
  });

  it("places every room without any two overlapping", () => {
    const { rooms } = layout(HOUSE);
    expect(rooms).toHaveLength(12);
    for (let i = 0; i < rooms.length; i++) {
      for (let j = i + 1; j < rooms.length; j++) {
        expect(overlaps(rooms[i], rooms[j]), `${rooms[i].name} / ${rooms[j].name}`).toBe(false);
      }
    }
  });

  it("puts living rooms on one side of the hallway and bedrooms on the other", () => {
    const { rooms } = layout(HOUSE);
    const hall = byName(rooms, "Hallway");
    expect(hall.band).toBe("spine");
    for (const name of ["Kitchen", "Lounge", "Garage"]) {
      expect(byName(rooms, name).y + byName(rooms, name).d).toBeCloseTo(hall.y, 5);
    }
    for (const name of ["Master", "Bed 2", "Bed 3"]) {
      expect(byName(rooms, name).y).toBeCloseTo(hall.y + hall.d, 5);
    }
  });

  it("puts the ensuite beside the master bedroom", () => {
    const { rooms } = layout(HOUSE);
    const master = byName(rooms, "Master");
    const ensuite = byName(rooms, "Ensuite");
    expect(ensuite.x).toBeCloseTo(master.x + master.w, 5);
  });

  it("gives every bedroom and wet room off the hallway a door", () => {
    const { rooms, openings } = layout(HOUSE);
    const hall = byName(rooms, "Hallway");
    const doorTo = (name: string) =>
      openings.some(
        (o) =>
          o.kind === "door" &&
          [o.hostIndex, o.otherIndex].includes(hall.index) &&
          [o.hostIndex, o.otherIndex].includes(byName(rooms, name).index),
      );
    for (const name of ["Master", "Bed 2", "Bed 3", "Bathroom"]) {
      expect(doorTo(name), name).toBe(true);
    }
  });

  it("joins the master and ensuite with a door, and kitchen to dining with an open gap", () => {
    const { rooms, openings } = layout(HOUSE);
    const pair = (a: string, b: string) =>
      openings.find(
        (o) =>
          [o.hostIndex, o.otherIndex].sort().join() ===
          [byName(rooms, a).index, byName(rooms, b).index].sort().join(),
      );
    expect(pair("Master", "Ensuite")?.kind).toBe("door");
    expect(pair("Kitchen", "Dining")?.kind).toBe("opening");
  });

  it("opens the ensuite from the master bedroom only, never the hallway", () => {
    const { rooms, openings } = layout(HOUSE);
    const ensuite = byName(rooms, "Ensuite").index;
    const partners = openings
      .filter((o) => o.hostIndex === ensuite || o.otherIndex === ensuite)
      .map((o) => (o.hostIndex === ensuite ? o.otherIndex : o.hostIndex));
    expect(partners).toEqual([byName(rooms, "Master").index]);
  });

  it("opens the hallway into the open-plan living area exactly once", () => {
    const { rooms, openings } = layout(HOUSE);
    const hall = byName(rooms, "Hallway").index;
    const living = new Set(
      rooms.filter((r) => r.zone === "living" || r.zone === "kitchen").map((r) => r.index),
    );
    const hallToLiving = openings.filter(
      (o) =>
        (o.hostIndex === hall && living.has(o.otherIndex)) ||
        (o.otherIndex === hall && living.has(o.hostIndex)),
    );
    expect(hallToLiving).toHaveLength(1);
    expect(hallToLiving[0].kind).toBe("opening");
  });

  it("swings hallway doors into the room, never into the hallway", () => {
    const { rooms, openings } = layout(HOUSE);
    const hall = byName(rooms, "Hallway").index;
    const hallDoors = openings.filter(
      (o) => o.kind === "door" && (o.hostIndex === hall || o.otherIndex === hall),
    );
    expect(hallDoors.length).toBeGreaterThan(0);
    expect(hallDoors.every((o) => o.hostIndex !== hall)).toBe(true);
  });

  it("never joins two bedrooms directly", () => {
    const { rooms, openings } = layout(HOUSE);
    const beds = new Set(rooms.filter((r) => r.zone === "sleep").map((r) => r.index));
    expect(openings.some((o) => beds.has(o.hostIndex) && beds.has(o.otherIndex))).toBe(false);
  });

  it("reaches every indoor room through doors or openings", () => {
    const { rooms, openings } = layout(HOUSE);
    const reached = new Set([byName(rooms, "Hallway").index]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const o of openings) {
        const a = reached.has(o.hostIndex);
        const b = reached.has(o.otherIndex);
        if (a !== b) {
          reached.add(a ? o.otherIndex : o.hostIndex);
          grew = true;
        }
      }
    }
    expect(rooms.filter((r) => !reached.has(r.index)).map((r) => r.name)).toEqual([]);
  });

  it("keeps every opening on its host wall and inside it", () => {
    const { rooms, openings } = layout(HOUSE);
    for (const o of openings) {
      const host = rooms.find((r) => r.index === o.hostIndex)!;
      const edgeLen = o.hostEdge % 2 === 0 ? host.w : host.d;
      const half = o.widthM / 2 / edgeLen;
      expect(o.t - half).toBeGreaterThanOrEqual(-1e-6);
      expect(o.t + half).toBeLessThanOrEqual(1 + 1e-6);
    }
  });

  it("uses the entered ceiling height and falls back to 2.4 m", () => {
    const { rooms, heightsAssumed } = layout(HOUSE);
    expect(byName(rooms, "Lounge")).toMatchObject({ heightM: 2.7, heightAssumed: false });
    expect(byName(rooms, "Kitchen")).toMatchObject({
      heightM: DEFAULT_CEILING_HEIGHT_M,
      heightAssumed: true,
    });
    expect(heightsAssumed).toBe(11);
  });

  it("lays out a house with no hallway so bedrooms still get a door", () => {
    const { rooms, openings } = layout("Lounge 5x4, Kitchen 3x3, Bed 1 3x3, Bed 2 3x3");
    expect(rooms.some((r) => r.band === "spine")).toBe(false);
    for (const name of ["Bed 1", "Bed 2"]) {
      const idx = byName(rooms, name).index;
      expect(openings.some((o) => o.hostIndex === idx || o.otherIndex === idx), name).toBe(true);
    }
  });

  it("never gives a room its only door through a bathroom", () => {
    const { rooms, openings, noAccess } = layout(HOUSE);
    const wet = new Set(rooms.filter((r) => r.zone === "wet").map((r) => r.index));
    const viaWet = openings.filter(
      (o) => o.reason === "reachability" && (wet.has(o.hostIndex) || wet.has(o.otherIndex)),
    );
    expect(viaWet).toEqual([]);
    expect(noAccess).toEqual([]);
  });

  it("opens the neighbour's side of every shared wall at the same spot", () => {
    const { rooms, openings } = layout(HOUSE);
    for (const o of openings) {
      expect(o.pair, `${o.hostIndex}->${o.otherIndex}`).not.toBeNull();
      const host = rooms.find((r) => r.index === o.hostIndex)!;
      const other = rooms.find((r) => r.index === o.otherIndex)!;
      const at = (r: PlacedRoom, edge: number, t: number) => {
        const c = placedRoomCorners(r);
        const a = c[edge];
        const b = c[(edge + 1) % 4];
        return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
      };
      const p1 = at(host, o.hostEdge, o.t);
      const p2 = at(other, o.pair!.edge, o.pair!.t);
      expect(Math.hypot(p1.x - p2.x, p1.y - p2.y)).toBeLessThan(0.05);
    }
  });

  it("handles a single room", () => {
    const { rooms, openings, widthM, depthM } = layout("Kitchen 4x3");
    expect(rooms).toHaveLength(1);
    expect(openings).toEqual([]);
    expect([widthM, depthM].sort()).toEqual([3, 4]);
  });

  it("starts the plan at the origin", () => {
    const { rooms } = layout(HOUSE);
    expect(Math.min(...rooms.map((r) => r.x))).toBe(0);
    expect(Math.min(...rooms.map((r) => r.y))).toBe(0);
  });

  it("is deterministic", () => {
    expect(layout(HOUSE)).toEqual(layout(HOUSE));
  });

  it("winds corners TL, TR, BR, BL", () => {
    const [room] = layout("Kitchen 4x3").rooms;
    const c = placedRoomCorners(room);
    expect(c[0]).toEqual({ x: 0, y: 0 });
    expect(c[2]).toEqual({ x: room.w, y: room.d });
  });
});
