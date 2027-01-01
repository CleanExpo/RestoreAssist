/**
 * RA-8508: the daily monitoring report judges each reading against the same
 * drying goal as everything else (lib/iicrc-dry-standards.ts): the job's
 * reference reading from unaffected like material, otherwise the guide value.
 * It never labels the goal as an IICRC S500 threshold, and reference and
 * invalidated readings are not counted as drying progress.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const m = vi.hoisted(() => ({
  session: vi.fn(),
  readable: vi.fn(),
  findUnique: vi.fn(),
  rooms: vi.fn(),
}));

vi.mock("next-auth", () => ({ getServerSession: m.session }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertInspectionReadable: m.readable,
  assertInspectionAssignedWrite: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: { inspection: { findUnique: m.findUnique }, sketchRoom: { findMany: m.rooms } },
}));

import { GET } from "../route";

const day = (d: string) => new Date(`2026-11-0${d}T09:00:00Z`);

const reading = (over: Record<string, unknown>) => ({
  id: "r",
  location: "Lounge",
  surfaceType: "timber",
  moistureLevel: 15,
  depth: "Surface",
  affectedArea: null,
  sketchRoomId: null,
  sketchRoom: null,
  mapX: null,
  mapY: null,
  isMonitoringPoint: true,
  notes: null,
  isBaseline: false,
  unit: null,
  invalidatedAt: null,
  recordedAt: day("2"),
  createdAt: day("2"),
  ...over,
});

async function report(readings: unknown[], dryingGoalRecord: unknown = null) {
  m.findUnique.mockResolvedValue({
    id: "insp_1",
    inspectionNumber: "INS-1",
    propertyAddress: "1 Test St",
    technicianName: null,
    inspectionDate: null,
    moistureReadings: readings,
    dryingGoalRecord,
    affectedAreas: [],
  });
  const res = await GET(new NextRequest("http://localhost/api/inspections/insp_1/monitoring-report"), {
    params: Promise.resolve({ id: "insp_1" }),
  });
  expect(res.status).toBe(200);
  return (await res.json()).report;
}

beforeEach(() => {
  vi.resetAllMocks();
  m.session.mockResolvedValue({ user: { id: "u1" } });
  m.readable.mockResolvedValue({ ok: true, data: {} });
  m.rooms.mockResolvedValue([]);
});

describe("monitoring report drying goal (RA-8508)", () => {
  it("a reading above the job's reference reading is not achieved, though it meets the guide", async () => {
    const r = await report([
      reading({ id: "b", location: "Hallway", moistureLevel: 12.5, isBaseline: true, recordedAt: day("1"), createdAt: day("1") }),
      reading({ id: "m", moistureLevel: 15 }),
    ]);
    const last = r.dailyLogs[r.dailyLogs.length - 1];
    expect(last.readings.map((x: { id: string }) => x.id)).toEqual(["m"]);
    expect(last.readings[0].target).toBe(12.5);
    expect(last.dryingStatus).not.toBe("ACHIEVED");
  });

  it("an invalidated reading does not count", async () => {
    const r = await report([
      reading({ id: "m1", moistureLevel: 22, recordedAt: day("2") }),
      reading({ id: "m2", moistureLevel: 5, recordedAt: day("3"), createdAt: day("3"), invalidatedAt: day("3") }),
    ]);
    const ids = r.dailyLogs.flatMap((l: { readings: { id: string }[] }) => l.readings.map((x) => x.id));
    expect(ids).toEqual(["m1"]);
  });

  it("names no standard for the goal", async () => {
    const r = await report([reading({ id: "m", moistureLevel: 10 })]);
    const text = JSON.stringify(r);
    expect(r.dailyLogs[0].dryingStatus).toBe("ACHIEVED");
    expect(text).not.toMatch(/IICRC|S500|§/);
  });
});

describe("monitoring report feeds the drying charts (RA-8590)", () => {
  it("returns the job's reference readings and each reading's unit", async () => {
    const r = await report([
      reading({ id: "b", location: "Hallway", moistureLevel: 12.5, isBaseline: true, unit: "%MC", recordedAt: day("1"), createdAt: day("1") }),
      reading({ id: "m", moistureLevel: 15, unit: "%MC" }),
    ]);
    expect(r.references).toEqual({ timber: 12.5 });
    expect(r.dailyLogs[r.dailyLogs.length - 1].readings[0].unit).toBe("%MC");
  });
});

describe("the headline covers every spot, not only the last day's (RA-9362)", () => {
  const hallDry = reading({ id: "h", location: "Hall", moistureLevel: 8, recordedAt: day("4"), createdAt: day("4") });

  it("is not achieved while another room's last reading, however late it arrived, is wet", async () => {
    const r = await report([
      reading({ id: "l", location: "Lounge", moistureLevel: 40, recordedAt: day("2"), createdAt: day("5") }),
      hallDry,
    ]);
    expect(r.dailyLogs.at(-1).dryingStatus).toBe("ACHIEVED");
    expect(r.overallDryingStatus).toBe("PROGRESSING");
  });

  it("is achieved once that room has been read again and is dry", async () => {
    const r = await report([
      reading({ id: "l", location: "Lounge", moistureLevel: 40, recordedAt: day("2") }),
      reading({ id: "l2", location: "Lounge", moistureLevel: 8, recordedAt: day("3") }),
      hallDry,
    ]);
    expect(r.overallDryingStatus).toBe("ACHIEVED");
  });

  it.each([
    ["a dry surface over a wet subsurface", "PROGRESSING", { depth: "Subsurface" }, {}],
    ["two rooms with one typed name", "PROGRESSING", { sketchRoomId: "a" }, { sketchRoomId: "b" }],
    ["a wet and a dry reading at the same moment", "PROGRESSING", {}, { recordedAt: day("2") }],
    ["the same wall under the guide's other name for it", "ACHIEVED", { surfaceType: "Timber / Hardwood" }, {}],
  ])("%s: %s", async (_what, expected, wet, dry) => {
    const r = await report([
      reading({ id: "wet", moistureLevel: 40, recordedAt: day("2"), ...wet }),
      reading({ id: "dry", moistureLevel: 8, recordedAt: day("3"), ...dry }),
      hallDry,
    ]);
    expect(r.overallDryingStatus).toBe(expected);
  });

  it("is not achieved when a wet and a dry reading name a room that two rooms share", async () => {
    const readings = [
      reading({ id: "wet", location: "Bedroom", moistureLevel: 40, recordedAt: day("2") }),
      reading({ id: "dry", location: "Bedroom", moistureLevel: 8, recordedAt: day("3") }),
    ];
    expect((await report(readings)).overallDryingStatus).toBe("ACHIEVED");
    m.rooms.mockResolvedValue([{ name: "Bedroom" }, { name: "bedroom " }]);
    expect((await report(readings)).overallDryingStatus).toBe("PROGRESSING");
  });

  it("is achieved when the dry reading was taken later on the same day as the wet one", async () => {
    const r = await report([
      reading({ id: "wet", moistureLevel: 40, recordedAt: day("2") }),
      reading({ id: "dry", moistureLevel: 8, recordedAt: new Date("2026-11-02T10:00:00Z") }),
    ]);
    expect(r.dailyLogs.at(-1).dryingStatus).not.toBe("ACHIEVED");
    expect(r.overallDryingStatus).toBe("ACHIEVED");
  });

  // 9 is under both the reference and the guide for timber, and over the guide for plasterboard.
  const reference = (surfaceType: string, unit: string | null) =>
    reading({ id: "ref", location: "Hall", surfaceType, moistureLevel: 12, unit, isBaseline: true, isMonitoringPoint: false, recordedAt: day("1"), createdAt: day("1") });
  const lounge = (surfaceType: string, unit: string | null, hour: number, moistureLevel: number) =>
    reading({ id: `l${hour}`, surfaceType, moistureLevel, unit, recordedAt: new Date(Date.UTC(2026, 10, 2, hour)) });

  it.each([
    ["WME", "PERCENT_MC", "PROGRESSING"],
    ["PERCENT_MC", "WME", "PROGRESSING"],
    [null, "PERCENT_MC", "PROGRESSING"],
    ["PERCENT_MC", "PERCENT_MC", "ACHIEVED"],
    ["WME", "WME", "ACHIEVED"],
  ])("a %s reference and %s readings: %s", async (refUnit, unit, expected) => {
    for (const material of ["timber", "plasterboard"]) {
      const ref = reference(material, refUnit);
      const sameDay = await report([ref, lounge(material, unit, 9, 25), lounge(material, unit, 10, 9)]);
      expect(sameDay.overallDryingStatus).toBe(expected);
      const dryAllDay = await report([ref, lounge(material, unit, 10, 9)]);
      expect(dryAllDay.dailyLogs.at(-1).dryingStatus).toBe("ACHIEVED");
      expect(dryAllDay.overallDryingStatus).toBe(expected);
    }
  });

  it("a WME reading with no reference is never called dry", async () => {
    const low = { surfaceType: "timber", unit: "WME" };
    const wet = reading({ ...low, id: "wet", moistureLevel: 40, recordedAt: day("2") });
    const dry = reading({ ...low, id: "dry", moistureLevel: 8, recordedAt: new Date("2026-11-02T10:00:00Z") });
    expect((await report([wet, dry])).overallDryingStatus).toBe("PROGRESSING");
    expect((await report([dry])).overallDryingStatus).toBe("PROGRESSING");
  });

  it("a room whose goal can't be known isn't cleared by another room's last day", async () => {
    const r = await report([
      { ...reference("Timber / Hardwood", null), moistureLevel: 25 },
      reading({ id: "lounge", surfaceType: "timber", unit: null, moistureLevel: 22, recordedAt: day("2") }),
      reading({ id: "hall", location: "Hall", surfaceType: "carpet", unit: "PERCENT_MC", moistureLevel: 1, recordedAt: day("3") }),
    ]);
    expect(r.dailyLogs.at(-1).dryingStatus).toBe("ACHIEVED");
    expect(r.overallDryingStatus).toBe("PROGRESSING");
  });

  it("a reference with no scale that is drier than the guide still holds the headline back", async () => {
    const ref = { ...reference("timber", null), moistureLevel: 6 };
    const r = await report([ref, lounge("timber", "PERCENT_MC", 9, 25), lounge("timber", "PERCENT_MC", 10, 9)]);
    expect(r.overallDryingStatus).toBe("PROGRESSING");
  });

  it("a room with nothing to compare it to holds the headline back", async () => {
    const wme = { surfaceType: "timber", unit: "WME" };
    const r = await report([
      reading({ ...wme, id: "wet", location: "Bath", moistureLevel: 40, recordedAt: day("2") }),
      reading({ ...wme, id: "dry", moistureLevel: 8, recordedAt: day("3") }),
    ]);
    expect(r.dailyLogs.at(-1).dryingStatus).toBe("ACHIEVED");
    expect(r.overallDryingStatus).toBe("PROGRESSING");
  });

  it("goes by the guide value kept with the job, as the sign-off does", async () => {
    const readings = [reading({ id: "m", surfaceType: "timber", unit: "PERCENT_MC", moistureLevel: 20 })];
    expect((await report(readings)).overallDryingStatus).toBe("PROGRESSING");
    expect((await report(readings, { materialTargets: { timber: 21 } })).overallDryingStatus).toBe("ACHIEVED");
  });

  it.each([null, "WME"])("knows a %s reference by the guide's other name for the material", async (unit) => {
    const r = await report([
      { ...reference("Timber / Hardwood", unit), moistureLevel: 7 },
      lounge("timber", "PERCENT_MC", 10, 11),
    ]);
    expect(r.overallDryingStatus).toBe("PROGRESSING");
  });
});
