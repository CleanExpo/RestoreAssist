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
}));

vi.mock("next-auth", () => ({ getServerSession: m.session }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertInspectionReadable: m.readable,
  assertInspectionAssignedWrite: async () => ({ ok: true, data: { inspectionManyWhere: {} } }),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: { inspection: { findUnique: m.findUnique, findFirst: async () => ({ id: "insp_1" }) } },
}));

import { GET, POST } from "../route";
import { evidenceVersion, judgeDrying } from "@/lib/drying-goal/evidence";

const day = (d: string) => new Date(`2026-11-0${d}T09:00:00Z`);

const reading = (over: Record<string, unknown>) => ({
  id: "r",
  location: "Lounge",
  surfaceType: "timber",
  moistureLevel: 15,
  depth: "Surface",
  sketchRoomId: null,
  sketchRoom: null,
  mapX: null,
  mapY: null,
  notes: null,
  isBaseline: false,
  unit: null,
  invalidatedAt: null,
  recordedAt: day("2"),
  createdAt: day("2"),
  ...over,
});

async function report(readings: unknown[], materialTargets?: Record<string, number>, timezone?: string) {
  m.findUnique.mockResolvedValue({
    id: "insp_1",
    inspectionNumber: "INS-1",
    propertyAddress: "1 Test St",
    technicianName: null,
    inspectionDate: null,
    moistureReadings: readings,
    affectedAreas: [],
    dryingGoalRecord: materialTargets ? { materialTargets } : null,
    user: { organization: timezone ? { timezone } : null },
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
    expect(r.references).toEqual({ "timber (% MC)": 12.5 });
    expect(r.dailyLogs[r.dailyLogs.length - 1].readings[0].unit).toBe("%MC");
  });
});

describe("the report agrees with the sign-off (RA-8804)", () => {
  const reference = reading({ id: "b", location: "Study", moistureLevel: 12, isBaseline: true, recordedAt: day("1") });

  it("is not at goal while a room read on an earlier day is still wet", async () => {
    const r = await report([
      reference,
      reading({ id: "wet", location: "Hall", moistureLevel: 30, recordedAt: day("1") }),
      reading({ id: "dry", location: "Kitchen", moistureLevel: 10 }),
    ]);
    expect(r.dailyLogs[1].dryingStatus).toBe("ACHIEVED");
    expect(r.overallDryingStatus).toBe("PROGRESSING");
  });

  it("keeps humidity out of the averages and the status", async () => {
    const r = await report([
      reference,
      reading({ id: "m", moistureLevel: 10 }),
      reading({ id: "h", moistureLevel: 80, unit: "RH" }),
      reading({ id: "h2", moistureLevel: 85, unit: "RH", recordedAt: day("3") }),
    ]);
    expect(r).toMatchObject({ currentAvgMoisture: 10, overallDryingStatus: "ACHIEVED" });
    expect(r.dailyLogs[0]).toMatchObject({
      avgMoisture: 10,
      maxMoisture: 10,
      readings: [{ id: "m" }],
      environmentReadings: [{ id: "h", value: 80, unit: "RH" }],
    });
    expect(r.dailyLogs[1]).toMatchObject({ avgMoisture: null, dryingStatus: "NO_DATA" });
  });

  it("shows the goals being signed for, and names those readings", async () => {
    const rows = [reading({ id: "m", moistureLevel: 10 })];
    const r = await report(rows, { Timber: 9 });
    expect(r.dailyLogs[0].readings[0]).toMatchObject({ target: 9, aboveTarget: true });
    expect(r.evidenceVersion).toBe(evidenceVersion(judgeDrying(rows as never, { Timber: 9 })));
  });
});

it.each(["null", "5", '{"date":1,"notes":[]}'])("notes sent as %s are refused with a reason", async (body) => {
  const res = await POST(
    new NextRequest("http://localhost/api/inspections/insp_1/monitoring-report", { method: "POST", body }),
    { params: Promise.resolve({ id: "insp_1" }) },
  );
  expect(res.status).toBe(400);
});

it("names a deep point apart from the surface one in the same room", async () => {
  const r = await report([
    reading({ id: "deep", depth: "Deep", moistureLevel: 30 }),
    reading({ id: "surface", moistureLevel: 10, recordedAt: day("3") }),
  ]);
  expect(r.dailyLogs[0].readings[0].point).toBe("Lounge, timber, Deep");
  expect(r.dailyLogs[1].readings[0].point).toBe("Lounge, timber, Surface");
});

it("puts a morning reading on that day where the business works", async () => {
  // 9 am on 27 December in Brisbane is still 26 December in UTC.
  const morning = { recordedAt: new Date("2026-12-26T23:00:00Z") };
  const late = { recordedAt: new Date("2026-12-27T13:30:00Z") };
  const days = async (zone: string) =>
    (await report([reading({ id: "a", ...morning }), reading({ id: "b", ...late })], undefined, zone)).dailyLogs.map(
      (log: { date: string }) => log.date,
    );
  expect(await days("Australia/Brisbane")).toEqual(["2026-12-27"]);
  expect(await days("Pacific/Auckland")).toEqual(["2026-12-27", "2026-12-28"]);
});

it.each([["bogus", 400], ["2026-02-31", 400], ["2026-11-05", 400], ["2026-11-02", 200]])(
  "a note dated %s answers %i",
  async (date, status) => {
    await report([reading({ id: "m" })]);
    const res = await POST(
      new NextRequest("http://localhost/api/inspections/insp_1/monitoring-report", {
        method: "POST",
        body: JSON.stringify({ date, notes: "Moved a dehumidifier" }),
      }),
      { params: Promise.resolve({ id: "insp_1" }) },
    );
    expect(res.status).toBe(status);
    if (status === 200) {
      expect((await res.json()).report.dailyLogs[0].technicianNotes).toBe("Moved a dehumidifier");
    }
  },
);
