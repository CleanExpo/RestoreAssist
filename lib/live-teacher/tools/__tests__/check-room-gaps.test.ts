import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({
  prisma: {
    sketchRoom: { findMany: vi.fn() },
  },
}));

import { S500_FIELD_MAP } from "@/lib/nir-standards-mapping";
import { prisma } from "@/lib/prisma";

import {
  buildRoomWalk,
  checkRoomGaps,
  gapsForRoom,
  type RoomWalkInput,
} from "../check-room-gaps";

const finishedRoom = (over: Partial<RoomWalkInput> = {}): RoomWalkInput => ({
  id: "room_done",
  name: "Kitchen",
  floorNumber: 0,
  areaM2: 12.5,
  materialSlug: "ceramic-tile",
  waterCategory: "CAT_1",
  readings: [{ unit: "WME", deviceVendor: "Delmhorst", deviceModel: "Navigator Pro" }],
  ...over,
});

describe("check_room_gaps — the room-level finisher", () => {
  it("passes a room only when every check is met", () => {
    expect(gapsForRoom(finishedRoom())).toEqual([]);
  });

  it("does not let one room's reading finish the house", () => {
    // check_report_gaps passes an inspection with ONE reading anywhere. The
    // room walk must still flag the bedroom that has none.
    const walk = buildRoomWalk([
      finishedRoom(),
      finishedRoom({ id: "room_bed1", name: "Bedroom 1", readings: [] }),
    ]);
    expect(walk.roomsDone).toBe(1);
    expect(walk.roomsTotal).toBe(2);
    expect(walk.rooms[1].gaps.map((g) => g.field)).toEqual(["moistureReading"]);
  });

  it("flags a reading with no units and no meter", () => {
    const fields = gapsForRoom(
      finishedRoom({ readings: [{ unit: " ", deviceVendor: null, deviceModel: null }] }),
    ).map((g) => g.field);
    expect(fields).toEqual(["readingUnit", "readingMeter"]);
  });

  it("accepts a meter identified by vendor alone", () => {
    const fields = gapsForRoom(
      finishedRoom({ readings: [{ unit: "WME", deviceVendor: "Tramex", deviceModel: null }] }),
    ).map((g) => g.field);
    expect(fields).not.toContain("readingMeter");
  });

  it("speaks the next unfinished room as one question", () => {
    const walk = buildRoomWalk([
      finishedRoom(),
      finishedRoom({
        id: "room_bed1",
        name: "Bedroom 1",
        materialSlug: null,
        areaM2: null,
        readings: [],
      }),
    ]);
    expect(walk.nextPrompt).toBe(
      "Bedroom 1: I still need a moisture reading, the flooring type and the affected area measurements.",
    );
  });

  it("walks lower floors first", () => {
    const walk = buildRoomWalk([
      finishedRoom({ id: "up", name: "Upstairs bath", floorNumber: 1, readings: [] }),
      finishedRoom({ id: "down", name: "Laundry", floorNumber: 0, readings: [] }),
    ]);
    expect(walk.nextPrompt?.startsWith("Laundry:")).toBe(true);
  });

  it("has nothing to say when every room is done", () => {
    expect(buildRoomWalk([finishedRoom()]).nextPrompt).toBeNull();
  });

  it("cites only clauses from the canonical field map, never invented ones", () => {
    const gaps = gapsForRoom(
      finishedRoom({
        materialSlug: null,
        areaM2: 0,
        waterCategory: null,
        readings: [{ unit: null, deviceVendor: null, deviceModel: null }],
      }),
    );
    const allowed = new Set<string | null>([
      S500_FIELD_MAP.moistureContent.clauseRef,
      S500_FIELD_MAP.waterCategory.clauseRef,
      null,
    ]);
    for (const gap of gaps) expect(allowed.has(gap.clauseRef)).toBe(true);
  });

  describe("database read", () => {
    beforeEach(() => vi.mocked(prisma.sketchRoom.findMany).mockReset());

    it("reads bounded, live rooms and only valid readings", async () => {
      vi.mocked(prisma.sketchRoom.findMany).mockResolvedValue([] as never);
      await checkRoomGaps({ inspectionId: "insp_1" });
      const args = vi.mocked(prisma.sketchRoom.findMany).mock.calls[0][0] as {
        where: Record<string, unknown>;
        take: number;
        select: { jobMoistureReadings: { where: unknown; take: number } };
      };
      expect(args.where).toEqual({
        sketch: { inspectionId: "insp_1" },
        hidden: false,
        detachedAt: null,
      });
      expect(args.take).toBeGreaterThan(0);
      expect(args.select.jobMoistureReadings.where).toEqual({ invalidatedAt: null });
      expect(args.select.jobMoistureReadings.take).toBeGreaterThan(0);
    });

    it("returns an empty walk when there is no plan", async () => {
      vi.mocked(prisma.sketchRoom.findMany).mockResolvedValue([] as never);
      const walk = await checkRoomGaps({ inspectionId: "insp_1" });
      expect(walk).toEqual({ rooms: [], roomsDone: 0, roomsTotal: 0, nextPrompt: null });
    });
  });
});
