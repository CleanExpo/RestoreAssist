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

describe("the headline covers every spot, not only the last day's (RA-9362)", () => {
  const hallDry = reading({ id: "h", location: "Hall", moistureLevel: 8, recordedAt: day("4"), createdAt: day("4") });

  it("is not achieved while another room's last reading, however late it arrived, is wet", async () => {
    const r = await report([
      reading({ id: "l", location: "Lounge", moistureLevel: 40, recordedAt: day("2"), createdAt: day("5") }),
      hallDry,
    ]);
    expect(r.dailyLogs.at(-1).dryingStatus).toBe("ACHIEVED");
    expect(r.overallDryingStatus).toBe("ABOVE_GOAL");
  });

  it("is achieved once that room has been read again and is dry", async () => {
    const r = await report([
      reading({ id: "l", location: "Lounge", moistureLevel: 40, recordedAt: day("2") }),
      reading({ id: "l2", location: "Lounge", moistureLevel: 8, recordedAt: day("3") }),
      hallDry,
    ]);
    expect(r.overallDryingStatus).toBe("ACHIEVED");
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
    expect(r.overallDryingStatus).toBe("ABOVE_GOAL");
  });

  it("keeps humidity out of the averages and the status", async () => {
    const r = await report([
      reference,
      reading({ id: "m", moistureLevel: 10 }),
      reading({ id: "h", moistureLevel: 80, unit: "RH" }),
      reading({ id: "h2", moistureLevel: 85, unit: "RH", recordedAt: day("3") }),
    ]);
    expect(r).toMatchObject({ currentMoisture: [{ scale: null, average: 10, highest: 10 }], overallDryingStatus: "ACHIEVED" });
    expect(r.dailyLogs[0]).toMatchObject({
      moisture: [{ scale: null, average: 10, highest: 10 }],
      readings: [{ id: "m" }],
      environmentReadings: [{ id: "h", value: 80, unit: "RH" }],
    });
    expect(r.dailyLogs[1]).toMatchObject({ moisture: [], dryingStatus: "NO_DATA" });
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

describe("readings on two meter scales", () => {
  const wme = (id: string, moistureLevel: number, over = {}) => reading({ id, moistureLevel, unit: "WME", ...over });
  const mc = (id: string, moistureLevel: number, over = {}) => reading({ id, moistureLevel, unit: "PERCENT_MC", ...over });
  const next = { recordedAt: day("3") };
  const later = { recordedAt: day("4") };

  it("averages each scale by itself", async () => {
    const r = await report([wme("a", 25), wme("b", 21, { location: "Den" }), mc("c", 15), reading({ id: "d", moistureLevel: 9, location: "Bath" })]);
    const moisture = [
      { scale: "WME", average: 23, highest: 25 },
      { scale: "% MC", average: 15, highest: 15 },
      { scale: null, average: 9, highest: 9 },
    ];
    expect(r.dailyLogs[0].moisture).toEqual(moisture);
    expect(r.currentMoisture).toEqual(moisture);
  });

  it("a change of meter is not drying", async () => {
    const r = await report([wme("a", 25), mc("b", 20, next)]);
    expect(r.dailyLogs[1]).toMatchObject({ dryingStatus: "ABOVE_GOAL", statusReason: expect.stringMatching(/nothing to compare/) });
  });

  it("compares a point with its own last reading, not with another point's", async () => {
    const r = await report([wme("a", 40), wme("b", 30, { ...next, location: "Den" }), wme("c", 35, later)]);
    expect(r.dailyLogs[1].statusReason).toMatch(/nothing to compare/);
    expect(r.dailyLogs[2].statusReason).toMatch(/average of 5\.00 \(WME\)/);
  });

  it("one scale drying does not hide the other standing still", async () => {
    const den = { location: "Den" };
    const r = await report([
      wme("a1", 40), wme("a2", 35, next), wme("a3", 30, later),
      mc("b1", 30, den), mc("b2", 30.2, { ...den, ...next }), mc("b3", 30.1, { ...den, ...later }),
    ]);
    expect(r.dailyLogs[1]).toMatchObject({ dryingStatus: "PLATEAU", statusReason: expect.stringMatching(/No reduction.*\(% MC\)/) });
    expect(r.dailyLogs[2]).toMatchObject({ dryingStatus: "PLATEAU", statusReason: expect.stringMatching(/last two visits \(% MC\)/) });
  });

  it("names a point that got wetter, even while the others dry", async () => {
    const den = { location: "Den" };
    const r = await report([
      wme("a1", 40), wme("a2", 25, next),
      wme("b1", 22, den), wme("b2", 28, { ...den, ...next }),
    ]);
    expect(r.dailyLogs[1]).toMatchObject({ dryingStatus: "RISING", statusReason: expect.stringMatching(/Wetter.*Den/) });
    expect(r.dailyLogs[1].statusReason).not.toMatch(/Lounge/);
  });

  it("never says at goal when the only reference is on the other scale", async () => {
    const rows = [wme("ref", 10, { isBaseline: true, location: "Study" }), mc("m", 15, { isMonitoringPoint: true })];
    const r = await report(rows);
    expect(r.overallDryingStatus).toBe("UNRESOLVED");
    expect(r.dailyLogs[0]).toMatchObject({
      dryingStatus: "UNRESOLVED",
      aboveTargetCount: 0,
      readings: [{ target: null, notCompared: "Needs a matching reference", aboveTarget: false }],
    });
    expect(judgeDrying(rows as never, null).met).toBe(false);
  });

  it("a manual revisit is not put on a scale once the job has used both", async () => {
    const r = await report([
      mc("ref", 18, { isBaseline: true, location: "Study" }),
      wme("a", 23),
      reading({ id: "b", moistureLevel: 15, ...next }),
    ]);
    expect(r.overallDryingStatus).toBe("UNRESOLVED");
    expect(r.dailyLogs[1]).toMatchObject({ readings: [{ unit: null, notCompared: "Needs a matching reference" }], moisture: [{ scale: null }] });
  });

  it("a manual revisit is judged and counted on the point's own scale when the job has used one", async () => {
    const r = await report([
      wme("ref", 18, { isBaseline: true, location: "Study" }),
      wme("a", 23),
      reading({ id: "b", moistureLevel: 15, ...next }),
    ]);
    expect(r.dailyLogs[1]).toMatchObject({ readings: [{ unit: "WME", target: 18 }], moisture: [{ scale: "WME" }] });
  });
});

describe("the drying record's first day (RA-8804)", () => {
  it.each([
    ["Australia/Perth", "2026-11-02"],
    ["Australia/Brisbane", "2026-11-03"],
  ])("is the date where the business works: %s", async (timezone, startDate) => {
    const late = new Date("2026-11-02T15:00:00Z");
    const r = await report([reading({ recordedAt: late, createdAt: late })], undefined, timezone);
    expect(r.startDate).toBe(startDate);
    expect(r.dailyLogs[0].date).toBe(startDate);
  });

  it("a note of nothing but spaces is refused", async () => {
    const res = await POST(
      new NextRequest("http://localhost/api/inspections/insp_1/monitoring-report", {
        method: "POST",
        body: JSON.stringify({ date: "2026-11-02", notes: "   " }),
      }),
      { params: Promise.resolve({ id: "insp_1" }) },
    );
    expect(res.status).toBe(400);
  });
});
