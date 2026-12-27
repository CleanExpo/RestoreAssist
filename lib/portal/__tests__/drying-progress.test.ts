import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { buildPortalDryingProgress, type PortalDryingReadingInput } from "../drying-progress";
import { getDryStandard } from "@/lib/iicrc-dry-standards";

const dry = getDryStandard("plasterboard").dryThreshold;
const r = (over: Partial<PortalDryingReadingInput>): PortalDryingReadingInput => ({
  location: "Kitchen",
  roomName: null,
  surfaceType: "plasterboard",
  moistureLevel: dry + 5,
  unit: null,
  isBaseline: false,
  invalidatedAt: null,
  recordedAt: "2026-11-01T01:00:00Z",
  ...over,
});

describe("homeowner day-by-day drying", () => {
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

  it("uses the floor-plan room name over the free-text location", () => {
    const [room] = buildPortalDryingProgress([r({ roomName: "Bedroom 1" })]);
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

  it("never carries a raw moisture value or a standard name", () => {
    const out = JSON.stringify(buildPortalDryingProgress([r({ moistureLevel: 37.25 })]));
    expect(out).not.toMatch(/37\.25|IICRC|S500/);
  });
});
