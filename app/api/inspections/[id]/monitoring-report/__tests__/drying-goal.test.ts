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
  assertInspectionAssignedWrite: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: { inspection: { findUnique: m.findUnique } },
}));

import { GET } from "../route";

const day = (d: string) => new Date(`2026-11-0${d}T09:00:00Z`);

const reading = (over: Record<string, unknown>) => ({
  id: "r",
  location: "Lounge",
  surfaceType: "timber",
  moistureLevel: 15,
  depth: "Surface",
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

describe("monitoring report counts moisture readings only (RA-9240)", () => {
  type Log = {
    avgMoisture: number | null;
    maxMoisture: number | null;
    readingCount: number;
    notAssessedCount: number;
    dryingStatus: string;
    statusReason: string;
    readings: Array<Record<string, unknown>>;
  };
  const last = (r: { dailyLogs: Log[] }) => r.dailyLogs[r.dailyLogs.length - 1];

  it("shows a humidity reading with its unit and leaves it out of every figure", async () => {
    const r = await report([
      reading({ id: "m", moistureLevel: 24 }),
      reading({ id: "h", moistureLevel: 80, unit: "RH" }),
      reading({ id: "t", moistureLevel: 4, unit: "CELSIUS" }),
    ]);
    expect(last(r)).toMatchObject({
      avgMoisture: 24,
      maxMoisture: 24,
      readingCount: 1,
      notAssessedCount: 2,
      aboveTargetCount: 1,
    });
    expect(last(r).readings.find((x) => x.id === "h")).toMatchObject({
      moistureLevel: 80,
      unit: "RH",
      assessed: false,
      target: null,
      aboveTarget: false,
    });
  });

  it.each(["RH", "CELSIUS", "%WME"])("a job with only a %s reading has no data, never achieved", async (unit) => {
    const r = await report([reading({ id: "h", moistureLevel: 5, unit })]);
    expect(r).toMatchObject({
      overallDryingStatus: "NO_DATA",
      currentAvgMoisture: null,
      totalDaysMonitored: 0,
    });
    expect(last(r)).toMatchObject({ dryingStatus: "NO_DATA", avgMoisture: null, maxMoisture: null });
  });

  it("a dry material beside one nobody could assess is not achieved", async () => {
    const dry = reading({ id: "m", moistureLevel: 10 });
    const r = await report([dry, reading({ id: "h", surfaceType: "concrete", moistureLevel: 2, unit: "RH" })]);
    expect(r.overallDryingStatus).toBe("NOT_ASSESSED");
    expect(last(r).dryingStatus).toBe("NOT_ASSESSED");
    expect((await report([dry])).overallDryingStatus).toBe("ACHIEVED");
  });

  it("the overall status counts an earlier wet reading that was not re-read", async () => {
    const r = await report([
      reading({ id: "w", moistureLevel: 30 }),
      reading({ id: "d", moistureLevel: 12 }),
      reading({ id: "l", moistureLevel: 11, recordedAt: day("4") }),
    ]);
    expect(r.overallDryingStatus).toBe("PROGRESSING");
    expect(last(r)).toMatchObject({ dryingStatus: "PROGRESSING", aboveTargetCount: 0 });
    expect(last(r).statusReason).toMatch(/earlier wet reading/);
  });

  it("the overall status counts another room that the latest day did not visit", async () => {
    const r = await report([
      reading({ id: "w", location: "Hall", moistureLevel: 30 }),
      reading({ id: "d", moistureLevel: 11, recordedAt: day("4") }),
    ]);
    expect(r.overallDryingStatus).not.toBe("ACHIEVED");
  });

  it("does not say every reading was at goal when a wet one was re-read dry the same day", async () => {
    const r = await report([
      reading({ id: "w", moistureLevel: 30, recordedAt: new Date("2026-11-21T00:30:00Z") }),
      reading({ id: "d", moistureLevel: 11, recordedAt: new Date("2026-11-21T12:30:00Z") }),
    ]);
    expect(last(r)).toMatchObject({
      dryingStatus: "ACHIEVED",
      aboveTargetCount: 1,
      statusReason: "Every material's standing reading is at or below its drying goal",
    });
  });

  it("a humidity-only last day does not change the status or the current average", async () => {
    const r = await report([
      reading({ id: "m", moistureLevel: 24 }),
      reading({ id: "h", moistureLevel: 5, unit: "RH", recordedAt: day("4") }),
    ]);
    expect(r).toMatchObject({
      overallDryingStatus: "PROGRESSING",
      currentAvgMoisture: 24,
      totalDaysMonitored: 1,
    });
    expect(last(r).dryingStatus).toBe("NO_DATA");
  });

  it("compares averages with the last measured day, not a humidity-only one", async () => {
    const r = await report([
      reading({ id: "a", moistureLevel: 40, recordedAt: day("1") }),
      reading({ id: "h", moistureLevel: 1, unit: "RH", recordedAt: day("2") }),
      reading({ id: "b", moistureLevel: 30, recordedAt: day("3") }),
    ]);
    expect(last(r).statusReason).toBe("Average moisture reduced 10.00% from previous day");
  });

  it("uses the certificate's stored target, and a reference overrides it", async () => {
    const at15 = reading({ id: "m", moistureLevel: 15 });
    const reference = reading({ id: "b", location: "Hall", moistureLevel: 16, isBaseline: true });
    const stored = { materialTargets: { timber: 12 } };
    const onStored = await report([at15], stored);
    expect(onStored.overallDryingStatus).not.toBe("ACHIEVED");
    expect(last(onStored).readings[0]).toMatchObject({ target: 12, aboveTarget: true });
    const withReference = await report([at15, reference], stored);
    expect(withReference.overallDryingStatus).toBe("ACHIEVED");
    expect(last(withReference).readings[0].target).toBe(16);
  });
});
