import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { buildPortalDryingProgress, type PortalDryingReadingInput } from "../drying-progress";
import { getDryStandard } from "@/lib/iicrc-dry-standards";

const dry = getDryStandard("plasterboard").dryThreshold;
let nextId = 0;
const r = (over: Partial<PortalDryingReadingInput>): PortalDryingReadingInput => ({
  id: `r${nextId++}`,
  depth: null,
  sketchRoomId: null,
  mapX: null,
  mapY: null,
  location: "Kitchen",
  sketchRoom: null,
  surfaceType: "plasterboard",
  moistureLevel: dry + 5,
  unit: null,
  isBaseline: false,
  invalidatedAt: null,
  recordedAt: "2026-11-01T01:00:00Z",
  ...over,
});

describe("homeowner day-by-day drying", () => {
  it("29 of 100 points is 29%, not 28%", () => {
    const points = Array.from({ length: 100 }, (_, i) =>
      r({ mapX: (i % 10) / 10, mapY: Math.floor(i / 10) / 10, moistureLevel: i < 29 ? dry : dry + 5 }),
    );
    expect(buildPortalDryingProgress(points)[0].days[0]).toMatchObject({ atGoal: 29, total: 100, pct: 29 });
  });

  it("tracks each day's share of readings at the dry standard, per room", () => {
    const rooms = buildPortalDryingProgress([
      r({ recordedAt: "2026-11-01T01:00:00Z" }),
      r({ surfaceType: "timber", moistureLevel: 99, recordedAt: "2026-11-01T02:00:00Z" }),
      r({ moistureLevel: dry - 0.1, recordedAt: "2026-11-02T01:00:00Z" }),
      r({ surfaceType: "timber", moistureLevel: 99, recordedAt: "2026-11-02T02:00:00Z" }),
    ]);
    expect(rooms).toHaveLength(1);
    expect(rooms[0].days.map((d) => d.pct)).toEqual([0, 50]);
    expect(rooms[0].summary).toBe("Kitchen: drying, 1 of 2 readings at the dry standard");
    expect(rooms[0].status).toBe("drying");
  });

  it("says a room is dry when every latest reading is at the standard", () => {
    const [room] = buildPortalDryingProgress([r({ moistureLevel: dry })]);
    expect(room.status).toBe("dry");
    expect(room.summary).toBe("Kitchen: at the dry standard, 1 of 1 reading at the dry standard");
  });

  it("gives no percentage while a point can't be judged, alone or beside a dry one", () => {
    const tile = r({ surfaceType: "Ceramic tile", moistureLevel: 8 });
    const [alone] = buildPortalDryingProgress([tile]);
    expect(alone.days.map((d) => d.pct)).toEqual([null]);
    expect(alone.summary).toContain("still being checked");
    const [mixed] = buildPortalDryingProgress([tile, r({ moistureLevel: dry })]);
    expect(mixed.days.map((d) => d.pct)).toEqual([null]);
    expect(mixed.status).toBe("drying");
  });

  it("uses the floor-plan room name over the free-text location", () => {
    const [room] = buildPortalDryingProgress([r({ sketchRoomId: "s1", sketchRoom: { name: "Bedroom 1", floorNumber: 0 } })]);
    expect(room.room).toBe("Bedroom 1");
  });

  it("ignores a voided reading, even when it is the newest", () => {
    const rooms = buildPortalDryingProgress([
      r({ moistureLevel: dry - 1 }),
      r({ moistureLevel: 99, invalidatedAt: "2026-11-01T05:00:00Z", recordedAt: "2026-11-01T04:00:00Z" }),
    ]);
    expect(rooms[0].days).toEqual([{ date: "2026-11-01", atGoal: 1, total: 1, pct: 100 }]);
  });

  it.each(["CELSIUS", "RH"])("a later %s reading never makes a wet room dry", (unit) => {
    const rooms = buildPortalDryingProgress([
      r({ surfaceType: "timber", moistureLevel: 25, unit: "WME" }),
      r({ surfaceType: "timber", moistureLevel: 1, unit, recordedAt: "2026-11-02T01:00:00Z" }),
    ]);
    expect(rooms[0]).toMatchObject({ status: "drying", atGoal: 0, total: 1 });
    expect(rooms[0].days).toHaveLength(1);
  });

  it("is not dry when the only reference is on another meter scale", () => {
    const [room] = buildPortalDryingProgress([
      r({ surfaceType: "timber", moistureLevel: 10, unit: "WME", isBaseline: true }),
      r({ surfaceType: "timber", moistureLevel: 15, unit: "PERCENT_MC" }),
    ]);
    expect(room.status).toBe("drying");
  });

  it("does not count a reference (baseline) reading as a room reading", () => {
    const rooms = buildPortalDryingProgress([
      r({ moistureLevel: dry - 1 }),
      r({ surfaceType: "timber", moistureLevel: 12, isBaseline: true, recordedAt: "2026-11-01T06:00:00Z" }),
    ]);
    expect(rooms[0].days).toEqual([{ date: "2026-11-01", atGoal: 1, total: 1, pct: 100 }]);
  });

  it("a point not read again still counts as it last was", () => {
    const [room] = buildPortalDryingProgress([
      r({ depth: "Deep", moistureLevel: 40 }),
      r({ moistureLevel: dry, recordedAt: "2026-11-02T01:00:00Z" }),
    ]);
    expect(room.days.map((d) => [d.atGoal, d.total, d.pct])).toEqual([[0, 1, 0], [1, 2, 50]]);
    expect(room.status).toBe("drying");
  });

  it("keeps two plan rooms with one name apart", () => {
    const up = { sketchRoomId: "up", sketchRoom: { name: "Bathroom", floorNumber: 1 } };
    const down = { sketchRoomId: "down", sketchRoom: { name: "Bathroom", floorNumber: 0 } };
    const rooms = buildPortalDryingProgress([r({ ...up, moistureLevel: 40 }), r({ ...down, moistureLevel: dry })]);
    expect(rooms.map((room) => [room.room, room.status])).toEqual([
      ["Bathroom (floor 0)", "dry"],
      ["Bathroom (floor 1)", "drying"],
    ]);
  });

  it("puts a reading on the day it is where the business works", () => {
    const [room] = buildPortalDryingProgress([r({ recordedAt: "2026-11-01T22:00:00Z" })], { timeZone: "Australia/Brisbane" });
    expect(room.days[0].date).toBe("2026-11-02");
  });

  it("gives no count, percentage or verdict when readings were left out", () => {
    const [room] = buildPortalDryingProgress([r({ moistureLevel: dry })], { truncated: true });
    expect(room).toEqual({
      room: "Kitchen", days: [], atGoal: null, total: null, status: "drying", summary: "Kitchen: still being checked",
    });
  });

  it.each([
    ["Kitchen north wall", ["Kitchen", "Pantry"], ["Kitchen"]],
    ["Kitchen / Pantry", ["Kitchen", "Pantry"], ["Kitchen", "Pantry"]],
    ["Bedroom", ["Bedroom 1", "Bedroom 2"], ["Bedroom 1", "Bedroom 2"]],
  ])("a wet point typed as '%s' keeps every room it could be in from being called dry", (location, rooms, held) => {
    const built = buildPortalDryingProgress([
      ...rooms.map((room) => r({ location: room, moistureLevel: dry })),
      r({ location }),
    ]);
    for (const room of rooms) {
      expect(built.find((b) => b.room === room)).toMatchObject(
        held.includes(room) ? { status: "drying", atGoal: null, days: [] } : { status: "dry", atGoal: 1 },
      );
    }
  });

  it("uses the goal stored for the job", () => {
    const [room] = buildPortalDryingProgress([r({ surfaceType: "timber", moistureLevel: 15 })], { materialTargets: { timber: 12 } });
    expect(room.status).toBe("drying");
  });

  it("never carries a raw moisture value or a standard name", () => {
    const out = JSON.stringify(buildPortalDryingProgress([r({ moistureLevel: 37.25 })]));
    expect(out).not.toMatch(/37\.25|IICRC|S500/);
  });
});
