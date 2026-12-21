import { describe, it, expect } from "vitest";
import { parseRoomList, roomListFromSeeds, roomZoneFor } from "@/lib/sketch/room-list-parser";

describe("parseRoomList", () => {
  it("reads a comma list in metres", () => {
    const { rooms, needsSize, problems } = parseRoomList(
      "Kitchen 4.2x3.6, Lounge 5 x 4, Ensuite 2.4×1.8",
    );
    expect(rooms.map((r) => [r.name, r.lengthM, r.widthM])).toEqual([
      ["Kitchen", 4.2, 3.6],
      ["Lounge", 5, 4],
      ["Ensuite", 2.4, 1.8],
    ]);
    expect(needsSize).toEqual([]);
    expect(problems).toEqual([]);
  });

  it("keeps a number in the room name (Bed 2 3x3.2)", () => {
    const [room] = parseRoomList("Bed 2 3x3.2").rooms;
    expect(room).toMatchObject({ name: "Bed 2", lengthM: 3, widthM: 3.2, zone: "sleep" });
  });

  it("reads bare millimetres from a tape or laser", () => {
    const [room] = parseRoomList("Master 3600 x 4200").rooms;
    expect(room).toMatchObject({ lengthM: 3.6, widthM: 4.2 });
  });

  it("honours explicit units, including a mixed pair", () => {
    const { rooms } = parseRoomList("Hall 1200mm x 6m; Robe 180cm by 60cm");
    expect(rooms.map((r) => [r.lengthM, r.widthM])).toEqual([
      [1.2, 6],
      [1.8, 0.6],
    ]);
  });

  it("accepts a decimal comma without splitting the entry", () => {
    const [room] = parseRoomList("Kitchen 4,2x3,6").rooms;
    expect(room).toMatchObject({ name: "Kitchen", lengthM: 4.2, widthM: 3.6 });
  });

  it("reads ceiling height in every common form", () => {
    const heights = parseRoomList(
      "Kitchen 4x3 h2.7\nLounge 5x4x2.55\nBed 3x3 ceiling 2.4m\nStudy 3x2.8 2.7 high",
    ).rooms.map((r) => r.heightM);
    expect(heights).toEqual([2.7, 2.55, 2.4, 2.7]);
  });

  it("leaves height null when none was given", () => {
    expect(parseRoomList("Kitchen 4x3").rooms[0].heightM).toBeNull();
  });

  it("splits several rooms written in one run with 'and'", () => {
    const { rooms } = parseRoomList("kitchen 4x3 and lounge 5x4 then bed 2 3x3");
    expect(rooms.map((r) => r.name)).toEqual(["Kitchen", "Lounge", "Bed 2"]);
  });

  it("keeps a room name that contains 'and'", () => {
    const [room] = parseRoomList("Kitchen and dining 6x4").rooms;
    expect(room.name).toBe("Kitchen and dining");
  });

  it("draws an area-only room square and says so", () => {
    const [room] = parseRoomList("Bathroom 6.25 m2").rooms;
    expect(room).toMatchObject({ lengthM: 2.5, widthM: 2.5, shapeAssumed: true });
  });

  it("never guesses a size for a room written without one", () => {
    const { rooms, needsSize } = parseRoomList("Kitchen 4x3, Hallway, Laundry");
    expect(rooms).toHaveLength(1);
    expect(needsSize).toEqual(["Hallway", "Laundry"]);
  });

  it("refuses an ambiguous or impossible size with a reason", () => {
    const { rooms, problems } = parseRoomList("Lounge 50x40, Shed 0.2x0.3");
    expect(rooms).toEqual([]);
    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatch(/Lounge/);
  });

  it("reads a dictated list on separate lines with bullets", () => {
    const { rooms } = parseRoomList("• Living 6 by 4.5\n• Meals 3.5 by 3\n");
    expect(rooms.map((r) => r.name)).toEqual(["Living", "Meals"]);
  });

  it("returns nothing for empty input", () => {
    expect(parseRoomList("")).toEqual({ rooms: [], needsSize: [], problems: [] });
  });
});

describe("roomZoneFor", () => {
  it.each([
    ["Ensuite", "wet"],
    ["Laundry", "wet"],
    ["Powder room", "wet"],
    ["Butler's pantry", "kitchen"],
    ["Master bedroom", "sleep"],
    ["WIR", "service"],
    ["Rumpus", "living"],
    ["Alfresco", "outdoor"],
    ["Hallway", "circulation"],
    ["Sub-floor", "other"],
  ])("%s is %s", (name, zone) => {
    expect(roomZoneFor(name)).toBe(zone);
  });
});

describe("roomListFromSeeds", () => {
  it("writes one line per room, with area and height when known", () => {
    const text = roomListFromSeeds([
      { name: "Kitchen", areaM2: 15.12, heightM: 2.7 },
      { name: "kitchen", areaM2: 3 },
      { name: "Hallway", areaM2: null },
      { name: "  ", areaM2: 9 },
    ]);
    expect(text).toBe("Kitchen 15.12 m2 h2.7\nHallway");
    const parsed = parseRoomList(text);
    expect(parsed.rooms[0]).toMatchObject({ name: "Kitchen", heightM: 2.7, shapeAssumed: true });
    expect(parsed.needsSize).toEqual(["Hallway"]);
  });

  it("keeps a job room's recorded area when it is drawn square", () => {
    const text = roomListFromSeeds([
      { name: "Kitchen", areaM2: 12.96 },
      { name: "Bed 2", areaM2: 9.6 },
      { name: "Study", areaM2: 7.25 },
    ]);
    const { rooms } = parseRoomList(text);
    expect(rooms.map((r) => r.name)).toEqual(["Kitchen", "Bed 2", "Study"]);
    for (const [r, area] of rooms.map((r, i) => [r, [12.96, 9.6, 7.25][i]] as const)) {
      expect(Math.abs(r.lengthM * r.widthM - area)).toBeLessThan(0.01);
    }
  });

  it("keeps millimetre sizes to the millimetre", () => {
    const [room] = parseRoomList("Kitchen 4235x3618").rooms;
    expect([room.lengthM, room.widthM]).toEqual([4.235, 3.618]);
  });

  it("keeps a job room name with a comma as one room", () => {
    const text = roomListFromSeeds([{ name: "Unit 3, Bathroom", areaM2: 5 }]);
    const result = parseRoomList(text);
    expect(result.rooms.map((r) => r.name)).toEqual(["Unit 3 - Bathroom"]);
    expect(result.needsSize).toEqual([]);
  });
});
