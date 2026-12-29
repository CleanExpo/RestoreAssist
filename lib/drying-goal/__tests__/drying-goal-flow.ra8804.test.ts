/**
 * RA-8804: the drying goal can be started and signed off from the screen's own
 * client, and that is enough for the claim to pass "Certify drying".
 *
 * The browser client, the real route handlers and the real claim guard all run
 * here. Only the session, the tenancy check and the database are stand-ins.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({
  goal: null as Row | null,
  readings: [] as Row[],
  /** A reading someone else saves between the first look and the write. */
  arriving: null as Row | null,
  viaAssignment: false,
  history: [] as Row[],
}));

const goalTable = {
  findUnique: async () => h.goal && { ...h.goal },
  findFirst: async () => h.goal && { ...h.goal },
  create: async ({ data }: { data: Row }) =>
    (h.goal = { id: "g1", startedAt: new Date(Date.now() - 3 * 864e5), signedOffBy: null, ...data }),
  updateMany: async ({ where, data }: { where: Row; data: Row }) => {
    if (!h.goal || h.goal.goalAchieved !== where.goalAchieved) return { count: 0 };
    Object.assign(h.goal, data);
    return { count: 1 };
  },
};
const db = {
  dryingGoalRecord: goalTable,
  inspection: {
    findFirst: async () => ({ id: "i1", moistureReadings: h.readings }),
    findUnique: async () => ({ user: { organization: { timezone: "Australia/Perth" } } }),
  },
  auditLog: { create: async ({ data }: { data: Row }) => void h.history.push(data) },
  moistureReading: {
    findMany: async () => {
      if (h.arriving) h.readings.push(h.arriving);
      h.arriving = null;
      return h.readings;
    },
  },
};

vi.mock("next-auth", () => ({ getServerSession: async () => ({ user: { id: "manager_1" } }) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/prisma", () => ({ get prisma() { return db; } }));
vi.mock("@/lib/pulse/notify-client-change", () => ({ notifyClientDryingChange: vi.fn() }));
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: async (req: Request, _user: string, work: (body: string) => unknown) =>
    work(await req.text()),
}));
vi.mock("@/lib/auth/assert-tenancy", () => {
  const ok = async () => ({
    ok: true,
    data: { inspectionManyWhere: { id: "i1" }, viaAssignment: h.viaAssignment },
  });
  return {
    assertInspectionReadable: ok,
    assertInspectionAssignedWrite: ok,
    writeWithinInspectionScope: async (_w: unknown, _d: unknown, work: (tx: unknown) => unknown) =>
      work(db),
  };
});

import { GET, POST, PUT } from "@/app/api/inspections/[id]/drying-goal/route";
import { getDryStandard } from "@/lib/iicrc-dry-standards";
import { READING_UNPLACED, REFERENCE_MISSING, SCALE_NOT_RECORDED } from "@/lib/drying-goal/evidence";
import { certifyDryingGuard } from "@/lib/progress/guards/drying";
import {
  DRYING_CATEGORIES,
  OutcomeUnknownError,
  agreedOption,
  certifyDryingGoal as sendSignOff,
  loadDryingGoal,
  startDryingGoal,
} from "../client";

const reading = (over: Row): Row => ({
  id: Math.random().toString(36),
  location: "Hall",
  surfaceType: "timber",
  depth: "Surface",
  sketchRoomId: null,
  sketchRoom: null,
  mapX: null,
  mapY: null,
  moistureLevel: 10,
  unit: "%MC",
  isBaseline: false,
  isMonitoringPoint: false,
  invalidatedAt: null,
  recordedAt: new Date(),
  createdAt: new Date(),
  ...over,
});

const guard = () =>
  certifyDryingGuard(db, {
    claimProgressId: "c1",
    reportId: "r1",
    inspectionId: "i1",
    fromState: "DRYING_ACTIVE",
    toState: "DRYING_CERTIFIED",
    key: "certify_drying",
  });

/** Signs for the readings the panel shows, or for the version a test names. */
const certifyDryingGoal = async (id: string, shown?: string) =>
  sendSignOff(id, shown ?? (await loadDryingGoal(id))!.evidenceVersion);

const START = { targetCategory: "Category 1", targetClass: "Class 2" };

beforeEach(() => {
  h.goal = null;
  h.history = [];
  h.arriving = null;
  h.viaAssignment = false;
  h.readings = [
    reading({ location: "Study", moistureLevel: 12, isBaseline: true }),
    reading({ moistureLevel: 10, isMonitoringPoint: true }),
  ];
  const handlers: Record<string, typeof PUT> = { GET, POST, PUT };
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) =>
    handlers[init.method ?? "GET"](
      new NextRequest(`http://localhost${url}`, {
        method: init.method,
        body: init.body as string | undefined,
        headers: init.headers as Record<string, string> | undefined,
      }),
      { params: Promise.resolve({ id: "i1" }) },
    ),
  );
});
afterEach(() => vi.unstubAllGlobals());

describe("start, certify, then the claim step", () => {
  it("a dry, signed-off job passes Certify drying", async () => {
    expect((await guard()).passed).toBe(false);
    expect(await loadDryingGoal("i1")).toBeNull();
    await startDryingGoal("i1", START);
    expect((await guard()).passed).toBe(false);
    expect((await certifyDryingGoal("i1")).status).toBe("ACHIEVED");
    expect((await loadDryingGoal("i1"))?.signedOffBy).toBe("manager_1");
    expect(await guard()).toMatchObject({ passed: true });
  });

  it("a wet reading is named and nothing is signed", async () => {
    h.readings.push(reading({ location: "Kitchen", moistureLevel: 30 }));
    await startDryingGoal("i1", START);
    const res = await certifyDryingGoal("i1");
    expect(res.status).toBe("IN_PROGRESS");
    expect(res.failingReadings).toMatchObject([
      { location: "Kitchen", moistureLevel: 30, target: 12 },
    ]);
    expect(h.goal).toMatchObject({ goalAchieved: false, signedOffBy: null });
    expect((await guard()).passed).toBe(false);
  });

  it("the assigned technician is refused with the server's own words", async () => {
    await startDryingGoal("i1", START);
    h.viaAssignment = true;
    await expect(certifyDryingGoal("i1")).rejects.toThrow(/job owner or a manager certifies/);
    expect(h.goal).toMatchObject({ goalAchieved: false });
  });

  it("a goal met without the sign-off holds the claim until it is signed", async () => {
    await startDryingGoal("i1", START);
    await fetch("/api/inspections/i1/drying-goal", { method: "PUT", body: "{}" });
    const metOn = h.goal!.goalAchievedAt;
    expect(h.goal).toMatchObject({ goalAchieved: true, signedOffBy: null });
    expect((await guard()).reason).toMatch(/signed off/);

    expect((await certifyDryingGoal("i1")).status).toBe("ACHIEVED");
    expect(h.goal).toMatchObject({ signedOffBy: "manager_1", goalAchievedAt: metOn });
    expect((await guard()).passed).toBe(true);
  });

  it.each([
    ["no reference reading", 0, /reference reading/],
    ["a withdrawn reference reading", 0, /reference reading/],
    ["no monitoring point", 1, /monitoring point/],
    ["only a humidity reference", 0, /reference reading/],
    ["only a temperature monitoring point", 1, /monitoring point/],
  ])("%s stops the sign-off and says what to add", async (what, index, says) => {
    if (what.includes("withdrawn")) h.readings[index].invalidatedAt = new Date();
    else if (what.startsWith("only a humidity")) h.readings[index].unit = "RH";
    else if (what.startsWith("only a temperature")) {
      h.readings[index].unit = "CELSIUS";
      h.readings.push(reading({ location: "Bath" }));
    } else Object.assign(h.readings[index], { isBaseline: false, isMonitoringPoint: index === 0 });
    await startDryingGoal("i1", START);
    const res = await certifyDryingGoal("i1");
    expect(res.status).toBe("IN_PROGRESS");
    expect(res.message).toMatch(says);
    expect(h.goal).toMatchObject({ goalAchieved: false, signedOffBy: null });
    // The claim step asks for the same things.
    Object.assign(h.goal!, { goalAchieved: true, signedOffBy: "manager_1", finalReadingsSnapshot: [] });
    expect((await guard()).passed).toBe(false);
  });

  it("a later temperature reading never hides a wet reading at the same spot", async () => {
    h.readings.push(
      reading({ location: "Bath", moistureLevel: 30, recordedAt: new Date(0) }),
      reading({ location: "Bath", moistureLevel: 11, unit: "CELSIUS" }),
    );
    await startDryingGoal("i1", START);
    const res = await certifyDryingGoal("i1");
    expect(res.status).toBe("IN_PROGRESS");
    expect(res.failingReadings).toMatchObject([{ location: "Bath", moistureLevel: 30 }]);
  });

  it.each([
    ["the goal number stays the same", { moistureLevel: getDryStandard("timber").dryThreshold }, true],
    ["it was taken on another material", { surfaceType: "concrete" }, false],
  ])("withdrawing the reference ends the sign-off even when %s", async (_what, reference, keepAnother) => {
    Object.assign(h.readings[0], reference);
    if (keepAnother) h.readings.push(reading({ surfaceType: "concrete", isBaseline: true }));
    await startDryingGoal("i1", START);
    await certifyDryingGoal("i1");
    h.readings[0].invalidatedAt = new Date();
    expect((await loadDryingGoal("i1"))?.signOffCurrent).toBe(false);
    expect((await guard()).passed).toBe(false);
    if (keepAnother) return;
    const again = await certifyDryingGoal("i1");
    expect(again.status).toBe("IN_PROGRESS");
    expect(again.message).toMatch(/reference reading/);
  });

  it("a dry surface never hides a wet reading deeper at the same spot", async () => {
    h.readings.splice(1, 0, reading({ depth: "Deep", moistureLevel: 30, recordedAt: new Date(0) }));
    await startDryingGoal("i1", START);
    const res = await certifyDryingGoal("i1");
    expect(res.status).toBe("IN_PROGRESS");
    expect(res.failingReadings).toMatchObject([{ location: "Hall", depth: "Deep", moistureLevel: 30 }]);
  });

  it("a wet reading after the sign-off holds the claim until it is dried and signed again", async () => {
    await startDryingGoal("i1", START);
    await certifyDryingGoal("i1");
    expect((await loadDryingGoal("i1"))?.signOffCurrent).toBe(true);
    const first = { ...h.goal };

    h.readings.push(reading({ location: "Bath", moistureLevel: 30 }));
    expect((await guard()).reason).toMatch(/1 reading\(s\) still above/);
    expect((await loadDryingGoal("i1"))?.signOffCurrent).toBe(false);
    expect((await certifyDryingGoal("i1")).status).toBe("IN_PROGRESS");
    expect(h.goal).toEqual(first);

    h.readings.push(reading({ location: "Bath", moistureLevel: 9, recordedAt: new Date(Date.now() + 1000) }));
    expect((await guard()).reason).toMatch(/Sign off again/);
    // A plain check must not replace the sign-off with an unsigned one.
    const plain = await fetch("/api/inspections/i1/drying-goal", { method: "PUT", body: "{}" });
    expect((await plain.json()).status).toBe("IN_PROGRESS");
    expect(h.goal).toEqual(first);
    // Nor may a sign-off that doesn't say which readings it is for.
    const unnamed = await fetch("/api/inspections/i1/drying-goal", { method: "PUT", body: '{"signedOffBy":true}' });
    expect(unnamed.status).toBe(400);
    expect(h.goal).toEqual(first);

    const shown = (await loadDryingGoal("i1"))!.evidenceVersion;
    expect((await certifyDryingGoal("i1", shown)).status).toBe("ACHIEVED");
    expect((await guard()).passed).toBe(true);
    expect(h.history).toHaveLength(1);
    expect(JSON.parse(h.history[0].previousValue as string)).toMatchObject({
      signedOffBy: "manager_1",
      finalReadingsSnapshot: { readings: [{ location: "Hall" }] },
    });
  });

  it.each([
    ["corrected", (r: Row) => (r.moistureLevel = 11)],
    ["withdrawn", (r: Row) => (r.invalidatedAt = new Date())],
    ["moved to another place", (r: Row) => (r.location = "Kitchen")],
    ["moved to another depth", (r: Row) => (r.depth = "Subsurface")],
    ["moved to another room", (r: Row) => (r.sketchRoomId = "room-2")],
  ])("a reading %s after the sign-off needs a new one", async (_what, change) => {
    h.readings.push(reading({ location: "Bath", isMonitoringPoint: true }));
    await startDryingGoal("i1", START);
    await certifyDryingGoal("i1");
    change(h.readings[2]);
    expect((await guard()).reason).toMatch(/Sign off again/);
  });
});

describe("signing for exactly what was shown", () => {
  it("a dry reading that arrives while signing needs another look", async () => {
    await startDryingGoal("i1", START);
    const { evidenceVersion } = (await loadDryingGoal("i1"))!;
    h.arriving = reading({ location: "Kitchen", moistureLevel: 8 });
    const res = await sendSignOff("i1", evidenceVersion);
    expect(res).toMatchObject({ status: "IN_PROGRESS", failingReadings: [] });
    expect(res.message).toMatch(/changed while you were signing/);
    expect(h.goal).toMatchObject({ goalAchieved: false, signedOffBy: null });
    expect((await certifyDryingGoal("i1")).status).toBe("ACHIEVED");
  });

  it("a reading added since the screen loaded needs another look", async () => {
    await startDryingGoal("i1", START);
    const shown = (await loadDryingGoal("i1"))!.evidenceVersion;
    h.readings.push(reading({ location: "Kitchen", moistureLevel: 8 }));
    expect((await certifyDryingGoal("i1", shown)).status).toBe("IN_PROGRESS");
    const latest = (await loadDryingGoal("i1"))!.evidenceVersion;
    expect((await certifyDryingGoal("i1", latest)).status).toBe("ACHIEVED");
  });
});

describe("pins on the plan", () => {
  const wet = { mapX: 0.2, mapY: 0.5, moistureLevel: 30, recordedAt: new Date(0) };

  it.each([
    ["a dry pin elsewhere in the room", [{ mapX: 0.8, mapY: 0.5 }]],
    ["a later reading with no pin, when there are two", [{ mapX: 0.8, mapY: 0.5, recordedAt: new Date(0) }, {}]],
  ])("a wet pin is not replaced by %s", async (_what, later) => {
    h.readings.push(...[wet, ...later].map((over) => reading({ location: "Lounge", ...over })));
    await startDryingGoal("i1", START);
    const res = await certifyDryingGoal("i1");
    expect(res.failingReadings).toMatchObject([{ location: "Lounge", moistureLevel: 30 }]);
  });

  it.each([
    ["pinned at about the same place", { mapX: 0.22, mapY: 0.48 }],
    ["with no pin", {}],
  ])("a repeat visit %s replaces the wet one", async (_what, later) => {
    h.readings.push(reading({ location: "Lounge", ...wet }), reading({ location: "Lounge", ...later }));
    await startDryingGoal("i1", START);
    expect((await certifyDryingGoal("i1")).status).toBe("ACHIEVED");
  });
});

describe("one reading clears one point at most", () => {
  const at = (mapX: number, moistureLevel: number, minute: number) =>
    reading({ location: "Lounge", mapX, mapY: 0.5, moistureLevel, recordedAt: new Date(minute * 6e4) });
  const certify = async (rows: Row[]) => {
    h.goal = null;
    h.readings = [...h.readings.filter((r) => r.location !== "Lounge"), ...rows];
    await startDryingGoal("i1", START);
    return certifyDryingGoal("i1");
  };

  it.each([
    ["between two wet pins", [at(0.2, 30, 1), at(0.28, 30, 2), at(0.24, 10, 3)]],
    ["between them, in the other order", [at(0.28, 30, 1), at(0.2, 30, 2), at(0.24, 10, 3)]],
    ["almost midway, just inside the nearer one's reach", [at(0.2, 30, 1), at(0.3, 10, 2), at(0.249, 10, 3)]],
    ["that looked like a repeat, until a second pin was found as near", [at(0.2, 30, 1), at(0.24, 10, 2), at(0.28, 10, 3)]],
    ["near the first pin of a point but not its latest", [at(0.24, 30, 1), at(0.2, 30, 2), at(0.28, 10, 3)]],
  ])("a dry pin %s leaves them wet", async (_what, rows) => {
    expect((await certify(rows)).status).toBe("IN_PROGRESS");
  });

  it("a dry visit nobody pinned holds the sign-off, until it is pinned", async () => {
    const loose = at(0.2, 10, 3);
    Object.assign(loose, { mapX: null, mapY: null });
    const res = await certify([at(0.2, 10, 1), at(0.8, 10, 2), loose]);
    expect(res.status).toBe("IN_PROGRESS");
    expect(res.message).toContain(READING_UNPLACED);
    expect((await guard()).passed).toBe(false);
    Object.assign(loose, { mapX: 0.8, mapY: 0.5 });
    expect((await certifyDryingGoal("i1")).status).toBe("ACHIEVED");
  });

  it.each([
    ["every point between them is dry", [at(0.2, 10, 1), at(0.28, 10, 2), at(0.24, 10, 3)]],
    ["two dry visits stand between two pins, one of them wet", [at(0.2, 30, 1), at(0.23, 10, 2), at(0.25, 10, 3), at(0.28, 10, 4)]],
    ["it was read twice, beside a neighbour", [at(0.25, 30, 1), at(0.25, 30, 2), at(0.2, 8, 3), at(0.2, 8, 4), at(0.31, 8, 5)]],
    ["it was read again a hair away", [at(0.25, 30, 1), at(0.249, 30, 2), at(0.2, 8, 3), at(0.31, 8, 4)]],
    ["it is nearest to another point", [at(0.1, 9, 1), at(0.14, 9, 2), at(0.2, 30, 3), at(0.151, 9, 4)]],
  ])("a pin nobody can match to one point is never certified, even when %s", async (_what, rows) => {
    const res = await certify(rows);
    expect(res.status).toBe("IN_PROGRESS");
    expect(res.message).toContain(READING_UNPLACED);
    expect((await guard()).passed).toBe(false);
  });

  it.each([0.15, 0.25])("a pin exactly 5%% away counts as a repeat, on either side: %f", async (mapX) => {
    expect((await certify([at(0.2, 30, 1), at(mapX, 9, 2)])).status).toBe("ACHIEVED");
  });

  it.each([[0.2, 0.28], [0.28, 0.2]])("once the unclear one is withdrawn, each must be read again: %f first, then %f", async (first, second) => {
    const between = at(0.24, 10, 3);
    const rows = [at(0.2, 30, 1), at(0.28, 30, 2), between, at(first, 10, 4), at(second, 10, 5)];
    expect((await certify(rows)).status).toBe("IN_PROGRESS");
    between.invalidatedAt = new Date();
    expect((await certify(rows.slice(0, 4))).failingReadings).toMatchObject([{ mapX: second, mapY: 0.5 }]);
    expect((await certify(rows)).status).toBe("ACHIEVED");
  });
});

describe("readings on two meter scales", () => {
  const wall = (over: Row) => reading({ location: "Wall", surfaceType: "drywall", ...over });
  const mc = { isBaseline: true, moistureLevel: 1, unit: "PERCENT_MC" };
  const wme = { isBaseline: true, moistureLevel: 12, unit: "WME" };
  const early = { recordedAt: new Date(0) };
  const certify = async (...rows: Row[]) => {
    h.readings.push(...rows.map(wall));
    await startDryingGoal("i1", START);
    const res = await certifyDryingGoal("i1");
    expect((await guard()).passed).toBe(res.status === "ACHIEVED");
    return res;
  };

  it.each([
    ["first", [{ ...mc, ...early }, wme]],
    ["last", [{ ...wme, ...early }, mc]],
  ])("a reading is held to the reference on its own scale, taken %s", async (_when, references) => {
    const res = await certify(...references, { moistureLevel: 8, unit: "PERCENT_MC" });
    expect(res.failingReadings).toMatchObject([{ moistureLevel: 8, target: 1, unit: "PERCENT_MC" }]);
  });

  it("asks for a reference on the same scale when the only one is on the other", async () => {
    // 1.2 is under the plasterboard guide, so only the missing reference stops it.
    const res = await certify(wme, { moistureLevel: 1.2, unit: "PERCENT_MC" });
    expect(res).toMatchObject({ status: "IN_PROGRESS", failingReadings: [] });
    expect(res.message).toMatch(/different meter scales.*same scale/);
  });

  it("a later dry reading on the other scale never hides a wet one", async () => {
    const res = await certify(mc, wme, { moistureLevel: 30, unit: "WME", ...early }, { moistureLevel: 1, unit: "PERCENT_MC" });
    expect(res.failingReadings).toMatchObject([{ moistureLevel: 30, target: 12, unit: "WME" }]);
  });

  it.each([
    ["WME", mc],
    ["PERCENT_MC", { ...wme, moistureLevel: 1.4 }],
  ])("a manual revisit of a %s point still needs a reference on that scale", async (unit, reference) => {
    const res = await certify(reference, { moistureLevel: 30, unit, ...early }, { moistureLevel: 0.8, unit: null, isMonitoringPoint: true });
    expect(res).toMatchObject({ status: "IN_PROGRESS", failingReadings: [] });
    expect(res.message).toMatch(/different meter scales/);
  });

  it("a manual revisit is recorded as judged on the point's scale", async () => {
    for (const row of h.readings) row.unit = "WME";
    await certify(wme, { moistureLevel: 30, unit: "WME", ...early }, { moistureLevel: 11, unit: null });
    expect(h.goal!.finalReadingsSnapshot).toMatchObject({
      readings: expect.arrayContaining([
        expect.objectContaining({ moistureLevel: 11, unit: "WME", unitAssumed: true, target: 12 }),
      ]),
    });
  });

  it("a manual revisit never clears a wet point once both scales are in use", async () => {
    // 11 is dry on the point's own scale and wet on the other, and nobody said which.
    const res = await certify(mc, wme, { moistureLevel: 30, unit: "WME", ...early }, { moistureLevel: 11, unit: null });
    expect(res.status).toBe("IN_PROGRESS");
    expect(res.failingReadings).toEqual(
      expect.arrayContaining([expect.objectContaining({ moistureLevel: 30, target: 12 })]),
    );
  });

  it("two visits that don't say their scale never clear one another once both are in use", async () => {
    const point = { isMonitoringPoint: true, unit: null };
    const res = await certify(mc, wme, { ...point, moistureLevel: 30, ...early }, { ...point, moistureLevel: 0.8 });
    expect(res.status).toBe("IN_PROGRESS");
    expect(res.failingReadings).toMatchObject([{ moistureLevel: 30 }]);
    expect(res.message).toContain(SCALE_NOT_RECORDED);
    expect((await guard()).passed).toBe(false);
  });

  it.each([
    ["alone", []],
    ["beside one that does", [{ surfaceType: "timber", moistureLevel: 17, unit: "WME", isBaseline: true }]],
  ])("a reference that doesn't say its scale, %s, never stands in for a missing one", async (_what, others) => {
    h.readings = [];
    const timber = { surfaceType: "timber", unit: null };
    const pine = { surfaceType: "pine", moistureLevel: 8 };
    const res = await certify(
      { ...timber, moistureLevel: 18, isBaseline: true },
      { ...timber, moistureLevel: 16, isMonitoringPoint: true },
      ...others,
      { ...pine, location: "Den", unit: "WME" },
      { ...pine, location: "Bath", unit: "PERCENT_MC" },
    );
    expect(res).toMatchObject({ status: "IN_PROGRESS", failingReadings: [] });
    expect(res.message).toMatch(/different meter scales/);
  });

  it("a reading on an unknown scale isn't passed by the guide once both are in use", async () => {
    h.readings[1].moistureLevel = 11;
    const res = await certify(
      { surfaceType: "concrete", moistureLevel: 2, unit: "WME", isBaseline: true },
      { surfaceType: "pine", moistureLevel: 11, unit: null },
    );
    expect(res).toMatchObject({ status: "IN_PROGRESS", failingReadings: [] });
    expect(res.message).toContain(SCALE_NOT_RECORDED);
  });

  it("a reference on an unknown scale isn't the one a sign-off needs", async () => {
    h.readings = [];
    const res = await certify(
      { surfaceType: "Ceramic tile", moistureLevel: 2, unit: null, isBaseline: true },
      { surfaceType: "timber", moistureLevel: 18, unit: "WME", isMonitoringPoint: true },
      { surfaceType: "timber", moistureLevel: 11, unit: "PERCENT_MC", location: "Kitchen" },
    );
    expect(res.status).toBe("IN_PROGRESS");
    expect(res.message).toContain(REFERENCE_MISSING);
    expect((await guard()).passed).toBe(false);
  });

  it("a wet reading read again on its own scale can be signed off", async () => {
    const res = await certify(mc, wme, { moistureLevel: 30, unit: "WME", ...early }, { moistureLevel: 11, unit: "WME" });
    expect(res.status).toBe("ACHIEVED");
  });
});

describe("met is not certified", () => {
  const put = async (body: string) =>
    (await fetch("/api/inspections/i1/drying-goal", { method: "PUT", body })).json();

  it("a plain check never says certified, and the first signature is not a repeat", async () => {
    await startDryingGoal("i1", START);
    expect((await put("{}")).certificate).toBeNull();
    expect((await put("{}")).message).toMatch(/still needs a sign-off/);
    expect((await certifyDryingGoal("i1")).status).toBe("ACHIEVED");
    expect(h.history.map((entry) => entry.action)).toEqual(["Drying goal signed off"]);
    expect((await put("{}")).message).toMatch(/certified and signed off/);
  });

  it("the certificate doesn't deny a reference the job has for another material", async () => {
    h.readings[0].surfaceType = "brick";
    await startDryingGoal("i1", START);
    const { evidenceVersion } = (await loadDryingGoal("i1"))!;
    expect((await put(JSON.stringify({ signedOffBy: true, evidenceVersion }))).certificate).toMatch(
      /no reference reading was recorded for these materials/,
    );
  });
});

describe("the same material under another name", () => {
  it("Drywall is judged as plasterboard, with its guide value or its reference", async () => {
    h.readings.push(reading({ location: "Lounge", surfaceType: "Drywall", moistureLevel: 8 }));
    await startDryingGoal("i1", START);
    const drywall = async () => (await certifyDryingGoal("i1")).failingReadings;
    expect(await drywall()).toMatchObject([{ surfaceType: "Drywall", target: 1.5 }]);
    h.readings.push(reading({ surfaceType: "plasterboard", moistureLevel: 0.9, isBaseline: true }));
    expect(await drywall()).toMatchObject([{ surfaceType: "Drywall", target: 0.9 }]);
  });

  it.each([
    ["Concrete", "Concrete slab", 1, 3],
    ["Vinyl", "Vinyl tile", 1, 3],
    ["Lino", "Vinyl / lino tiles", 1, 3],
    ["Carpet", "Carpet & underlay", 1, 2],
    ["Timber", "Timber skirting board", 9, 11],
  ])("a %s reference sets the goal for %s", async (reference, surfaceType, target, moistureLevel) => {
    h.readings.push(
      reading({ surfaceType: reference, moistureLevel: target, isBaseline: true, recordedAt: new Date(Date.now() + 1000) }),
      reading({ location: "Lounge", surfaceType, moistureLevel }),
    );
    await startDryingGoal("i1", START);
    expect((await certifyDryingGoal("i1")).failingReadings).toEqual(
      expect.arrayContaining([expect.objectContaining({ surfaceType, target })]),
    );
  });

  it.each([
    ["Hardwood-look tile", 14],
    ["Other wall", 14],
    ["Other floor", 14],
  ])("%s has no goal of its own, before or after the goal is started", async (surfaceType, moistureLevel) => {
    h.readings.push(reading({ location: "Lounge", surfaceType, moistureLevel }));
    await startDryingGoal("i1", START);
    const res = await certifyDryingGoal("i1");
    expect(res).toMatchObject({ status: "IN_PROGRESS", failingReadings: [] });
    expect(res.message).toMatch(/no guide value/);
  });

  it.each(["Plywood", "Timber floor boards", "Timber internal wall", "Timber door", "Timber window frame"])(
    "%s is held to the job's timber reference when that is stricter than the guide",
    async (surfaceType) => {
      h.readings.push(reading({ location: "Lounge", surfaceType, moistureLevel: 15 }));
      await startDryingGoal("i1", START);
      expect((await certifyDryingGoal("i1")).failingReadings).toMatchObject([
        { surfaceType, moistureLevel: 15, target: 12, basis: "reference" },
      ]);
    },
  );

  it("a like material's reference never makes a goal looser", async () => {
    h.readings[0].moistureLevel = 24;
    h.readings.push(reading({ location: "Lounge", surfaceType: "Plywood", moistureLevel: 21 }));
    await startDryingGoal("i1", START);
    expect((await certifyDryingGoal("i1")).failingReadings).toMatchObject([
      { surfaceType: "Plywood", target: 19, basis: "guide" },
    ]);
  });

  it.each(["Woodgrain tile", "Timber-look floor", "Timber oil", "Woodchip wallpaper", "Vinyl-look tile", "Carpet-look tile"])(
    "%s doesn't get the guide value of what it only looks like",
    async (surfaceType) => {
      h.readings.push(reading({ location: "Lounge", surfaceType, moistureLevel: 2 }));
      await startDryingGoal("i1", START);
      const res = await certifyDryingGoal("i1");
      expect(res).toMatchObject({ status: "IN_PROGRESS", failingReadings: [] });
      expect(res.message).toMatch(/no guide value/);
    },
  );

  it.each([
    ["Carpet underlay", "Carpet"],
    ["Subfloor", "Particleboard"],
  ])("a wet %s is not cleared by dry %s at the same spot", async (wet, dry) => {
    h.readings.push(
      reading({ location: "Lounge", surfaceType: wet, moistureLevel: 30, recordedAt: new Date(0) }),
      reading({ location: "Lounge", surfaceType: dry, moistureLevel: 1 }),
    );
    await startDryingGoal("i1", START);
    expect((await certifyDryingGoal("i1")).failingReadings).toMatchObject([{ surfaceType: wet, moistureLevel: 30 }]);
  });

  it("a reference on an Other floor says nothing about an Other wall", async () => {
    h.readings = [
      reading({ surfaceType: "Other floor", moistureLevel: 18, isBaseline: true }),
      reading({ surfaceType: "Other wall", moistureLevel: 15, isMonitoringPoint: true }),
    ];
    await startDryingGoal("i1", START);
    expect((await certifyDryingGoal("i1")).message).toMatch(/no guide value/);
  });

  it("wood-look vinyl uses the vinyl reference", async () => {
    h.readings.push(
      reading({ surfaceType: "Vinyl", moistureLevel: 1, isBaseline: true }),
      reading({ location: "Lounge", surfaceType: "Wood-look vinyl", moistureLevel: 3 }),
    );
    await startDryingGoal("i1", START);
    expect((await certifyDryingGoal("i1")).failingReadings).toMatchObject([{ target: 1 }]);
  });
});

describe("what a sign-off covers", () => {
  it.each<[string, () => void]>([
    ["a point is moved on the plan", () => void (h.readings[1].mapX = 0.8)],
    ["a point is moved up the plan", () => void (h.readings[1].mapY = 0.9)],
    [
      "the reference is replaced by another of the same value",
      () => {
        h.readings[0].invalidatedAt = new Date();
        h.readings.push(reading({ location: "Study", moistureLevel: 12, isBaseline: true }));
      },
    ],
    ["the reference turns out to be from another room", () => void (h.readings[0].location = "Hall")],
    ["the reference is moved on the plan", () => void (h.readings[0].mapX = 0.9)],
    ["the reference is moved up the plan", () => void (h.readings[0].mapY = 0.9)],
    [
      "another point is marked for monitoring instead",
      () => {
        h.readings[1].isMonitoringPoint = false;
        h.readings[2].isMonitoringPoint = true;
      },
    ],
  ])("ends when %s", async (_what, change) => {
    Object.assign(h.readings[1], { mapX: 0.2, mapY: 0.5 });
    h.readings.push(reading({ location: "Den" }));
    await startDryingGoal("i1", START);
    const shown = (await loadDryingGoal("i1"))!.evidenceVersion;
    expect((await certifyDryingGoal("i1", shown)).status).toBe("ACHIEVED");
    expect((await guard()).passed).toBe(true);
    change();
    expect((await guard()).passed).toBe(false);
    expect((await certifyDryingGoal("i1", shown)).status).toBe("IN_PROGRESS");
  });

  it("a reference for another material counts too, when every goal is a guide value", async () => {
    h.readings[0].surfaceType = "brick";
    await startDryingGoal("i1", START);
    const shown = (await loadDryingGoal("i1"))!.evidenceVersion;
    expect((await certifyDryingGoal("i1", shown)).status).toBe("ACHIEVED");
    h.readings[0].invalidatedAt = new Date();
    h.readings.push(reading({ surfaceType: "concrete", isBaseline: true }));
    expect((await guard()).passed).toBe(false);
    expect((await certifyDryingGoal("i1", shown)).status).toBe("IN_PROGRESS");
  });

  it("the claim's record counts points, not visits", async () => {
    h.readings.push(reading({ isMonitoringPoint: true }));
    await startDryingGoal("i1", START);
    await certifyDryingGoal("i1");
    expect((await guard()).snapshot).toMatchObject({ monitoringCount: 1 });
  });

  it("a refusal names the readings it is about", async () => {
    h.readings.push(reading({ location: "Kitchen", moistureLevel: 30 }));
    await startDryingGoal("i1", START);
    const { evidenceVersion } = (await loadDryingGoal("i1"))!;
    expect(await certifyDryingGoal("i1")).toMatchObject({ status: "IN_PROGRESS", evidenceVersion });
  });
});

it("a gateway's message about a lost reply still says to check first", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ message: "Upstream timed out" }, { status: 504 }));
  await expect(sendSignOff("i1", "v1")).rejects.toBeInstanceOf(OutcomeUnknownError);
});

describe("readings with the same time", () => {
  it.each([[[10, 30]], [[30, 10]]])("%j counts as wet, whichever is listed first", async (levels) => {
    const recordedAt = new Date();
    h.readings.push(...levels.map((moistureLevel) => reading({ location: "Bath", moistureLevel, recordedAt })));
    await startDryingGoal("i1", START);
    expect((await certifyDryingGoal("i1")).failingReadings).toMatchObject([{ moistureLevel: 30 }]);
  });

  it.each([[[9, 12]], [[12, 9]]])("references %j use the stricter goal", async (levels) => {
    const recordedAt = new Date();
    h.readings = levels.map((moistureLevel) => reading({ moistureLevel, isBaseline: true, recordedAt }));
    h.readings.push(reading({ location: "Hall", moistureLevel: 10, isMonitoringPoint: true }));
    await startDryingGoal("i1", START);
    expect((await certifyDryingGoal("i1")).failingReadings).toMatchObject([{ target: 9 }]);
  });
});

it("the drying curve ignores humidity, references and withdrawn readings", async () => {
  // The curve is only forecast while something is still wet.
  h.readings.push(reading({ location: "Bath", moistureLevel: 25, unit: "%MC" }));
  await startDryingGoal("i1", START);
  const start = async () => {
    const res = await fetch("/api/inspections/i1/drying-goal");
    return (await res.json()).targetCurve.daily[0].targetMC;
  };
  const before = await start();
  h.readings.push(
    reading({ moistureLevel: 85, unit: "RH" }),
    reading({ moistureLevel: 70, isBaseline: true, surfaceType: "concrete" }),
    reading({ moistureLevel: 60, invalidatedAt: new Date() }),
  );
  expect(await start()).toBe(before);
});

describe("two rooms with the same name", () => {
  const old = { recordedAt: new Date(0), createdAt: new Date(0) };
  const up = { sketchRoomId: "up", sketchRoom: { floorNumber: 1 } };
  const hall = (over: Row) => reading({ location: "Landing", ...over });

  it.each([
    ["the other room is read dry later", [hall({ ...up, moistureLevel: 30, ...old }), hall({ sketchRoomId: "down" })]],
    ["a later dry reading doesn't say which room", [
      hall({ ...up, moistureLevel: 30, ...old }),
      hall({ sketchRoomId: "down", ...old }),
      hall({}),
    ]],
  ])("a wet room still stops the sign-off when %s", async (_what, rows) => {
    h.readings.push(...rows);
    await startDryingGoal("i1", START);
    const res = await certifyDryingGoal("i1");
    expect(res.status).toBe("IN_PROGRESS");
    expect(res.failingReadings).toMatchObject([{ location: "Landing", moistureLevel: 30, floor: 1 }]);
  });

  it("a dry reading with no room link never clears the one linked room of its name", async () => {
    // The building can hold a second Landing that isn't on the plan.
    h.readings.push(hall({ ...up, moistureLevel: 30, ...old }), hall({}));
    await startDryingGoal("i1", START);
    const res = await certifyDryingGoal("i1");
    expect(res.status).toBe("IN_PROGRESS");
    expect(res.failingReadings).toMatchObject([{ moistureLevel: 30, floor: 1 }]);
  });

  it("a later reading linked to the same room replaces the earlier one", async () => {
    h.readings.push(hall({ ...up, moistureLevel: 30, ...old }), hall({ ...up }));
    await startDryingGoal("i1", START);
    expect((await certifyDryingGoal("i1")).status).toBe("ACHIEVED");
  });
});

describe("a body that is not an object", () => {
  it.each(['{"signedOffBy":[]}', '{"signedOffBy":-1}', '{"evidenceVersion":7}'])(
    "%s never asks for a sign-off",
    async (body) => {
      await startDryingGoal("i1", START);
      const res = await fetch("/api/inspections/i1/drying-goal", { method: "PUT", body });
      expect(res.status).toBe(400);
      expect(h.goal).toMatchObject({ goalAchieved: false });
    },
  );

  it.each(["null", "[]", "5", "{"])("%s is refused with a reason", async (body) => {
    await startDryingGoal("i1", START);
    for (const method of ["POST", "PUT"]) {
      const res = await fetch("/api/inspections/i1/drying-goal", { method, body });
      expect([method, res.status]).toEqual([method, 400]);
    }
  });
});

describe("a save with no readable answer", () => {
  it("is never reported as unchanged", async () => {
    await startDryingGoal("i1", START);
    const { evidenceVersion } = (await loadDryingGoal("i1"))!;
    const server = globalThis.fetch;
    vi.stubGlobal("fetch", async (...args: Parameters<typeof fetch>) => {
      await server(...args);
      throw new TypeError("network");
    });
    await expect(sendSignOff("i1", evidenceVersion)).rejects.toBeInstanceOf(OutcomeUnknownError);
    expect(h.goal).toMatchObject({ signedOffBy: "manager_1" });
    await expect(loadDryingGoal("i1")).rejects.toThrow("No connection. Try again.");
  });

  it.each([
    ["a gateway page", () => new Response("<html>", { status: 502 }), true],
    ["a cut-off success", () => new Response("{", { status: 200 }), true],
    ["the server's own refusal", () => Response.json({ error: "No" }, { status: 409 }), false],
  ])("treats %s correctly", async (_what, answer, unknown) => {
    vi.stubGlobal("fetch", async () => answer());
    const err = await startDryingGoal("i1", START).catch((e) => e);
    expect(err instanceof OutcomeUnknownError).toBe(unknown);
  });
});

describe("agreedOption", () => {
  it("fills in only what every area agrees on", () => {
    expect(agreedOption(["Category 2", "2"], DRYING_CATEGORIES)).toBe("Category 2");
    expect(agreedOption(["Category 2", "Category 3"], DRYING_CATEGORIES)).toBe("");
    expect(agreedOption(["Category 2", null], DRYING_CATEGORIES)).toBe("");
    expect(agreedOption([], DRYING_CATEGORIES)).toBe("");
    for (const odd of ["Class 2", "Category 12", "-1", "1.5", "Room 1"]) {
      expect(agreedOption([odd], DRYING_CATEGORIES)).toBe("");
    }
  });
});

describe("one owner for the drying-goal address", () => {
  it("no screen or component types the address itself", () => {
    const root = path.resolve(__dirname, "../../..");
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const full = path.join(dir, name);
        if (name === "__tests__") return [];
        if (statSync(full).isDirectory()) return files(full);
        return /\.tsx?$/.test(name) ? [full] : [];
      });
    const callers = ["app/dashboard", "components"]
      .flatMap((dir) => files(path.join(root, dir)))
      .filter((file) => /\/drying-goal[`"'?]/.test(readFileSync(file, "utf8")));
    expect(callers).toEqual([]);
  });
});

describe("the forecast and the record of a sign-off", () => {
  const goalAnswer = async () => (await fetch("/api/inspections/i1/drying-goal")).json();

  it("a dry job has no finish day still to come, before or after signing", async () => {
    h.readings.unshift(reading({ moistureLevel: 30, unit: "%MC", recordedAt: new Date(0) }));
    await startDryingGoal("i1", START);
    expect(await goalAnswer()).toMatchObject({ targetCurve: null, projectedCompletion: null });
    expect((await certifyDryingGoal("i1")).status).toBe("ACHIEVED");
    expect(await goalAnswer()).toMatchObject({ targetCurve: null, projectedCompletion: null });
  });

  it("a wet point gives one finish day, still to come", async () => {
    h.readings.push(reading({ location: "Bath", moistureLevel: 25, unit: "%MC" }));
    await startDryingGoal("i1", START);
    const { targetCurve, projectedCompletion } = await goalAnswer();
    expect(new Date(projectedCompletion.date).getTime()).toBeGreaterThan(Date.now());
    expect(targetCurve).not.toHaveProperty("projectedCompletionDay");
    expect(targetCurve).not.toHaveProperty("completionDay");
  });

  it("keeps its own copy of the references it was signed on", async () => {
    await startDryingGoal("i1", START);
    await certifyDryingGoal("i1");
    const reference = h.readings.find((r) => r.isBaseline)!;
    expect((h.goal!.finalReadingsSnapshot as Row).evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: reference.id, kind: "reference", location: reference.location, moistureLevel: reference.moistureLevel }),
      ]),
    );
  });

  it("covers the floor the signer was shown", async () => {
    const room = { sketchRoomId: "s1", sketchRoom: { floorNumber: 1 } };
    h.readings = h.readings.map((r) => ({ ...r, ...room }));
    await startDryingGoal("i1", START);
    expect((await certifyDryingGoal("i1")).status).toBe("ACHIEVED");
    expect((await guard()).passed).toBe(true);
    h.readings = h.readings.map((r) => ({ ...r, sketchRoom: { floorNumber: 2 } }));
    expect((await guard()).passed).toBe(false);
  });

  it("a sign-off from before versions were kept is never called a change", async () => {
    await startDryingGoal("i1", START);
    await certifyDryingGoal("i1");
    h.goal!.finalReadingsSnapshot = [];
    expect(await loadDryingGoal("i1")).toMatchObject({ signOffCurrent: false, signOffUnproven: true, timeZone: "Australia/Perth" });
    expect((await guard()).reason).toMatch(/before we kept a record/);
    expect((await guard()).reason).not.toMatch(/have changed/);
  });
});
