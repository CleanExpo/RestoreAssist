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
  /** A reading someone else saves once the request has looked, before it writes. */
  arriving: null as Row | null,
  looked: false,
  viaAssignment: false,
  history: [] as Row[],
  rooms: [] as string[],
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
  moisturePoint: { findMany: async () => [] },
  siteVisit: { findFirst: async () => null },
  sketchRoom: { findMany: async () => h.rooms.map((name) => ({ name })) },
  auditLog: { create: async ({ data }: { data: Row }) => void h.history.push(data) },
  moistureReading: {
    findMany: async () => {
      if (h.arriving && h.looked) {
        h.readings.push(h.arriving);
        h.arriving = null;
      }
      h.looked = h.arriving !== null;
      return h.readings.map((row) => ({ ...row }));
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
import {
  MEASURED_AGAIN_NEEDED,
  MEASURED_AGAIN_SHARED,
  REFERENCE_ALSO_MEASURED,
  REFERENCE_MISSING,
  REFERENCE_NEEDED,
  SCALE_NOT_RECORDED,
  type MeasuredAgain,
  judgeDrying,
  type DryingReading,
} from "@/lib/drying-goal/evidence";
import { certifyDryingGuard } from "@/lib/progress/guards/drying";
import {
  DRYING_CATEGORIES,
  OutcomeUnknownError,
  agreedOption,
  certifyDryingGoal as sendSignOff,
  loadDryingGoal,
  startDryingGoal,
} from "../client";
import { beginCapture } from "@/lib/offline/account-boundary";

const reading = (over: Row): Row => ({
  id: Math.random().toString(36),
  location: "Hall",
  surfaceType: "timber",
  depth: "Surface",
  affectedArea: null,
  sketchRoomId: null,
  moisturePoint: { findMany: async () => [] },
  siteVisit: { findFirst: async () => null },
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
const certifyDryingGoal = async (id: string, shown?: string, again: MeasuredAgain = {}) =>
  sendSignOff(id, shown ?? (await loadDryingGoal(id))!.evidenceVersion, again, beginCapture());

/** The points the panel lists as still above their goal. */
const wetPoints = async () =>
  (await loadDryingGoal("i1"))!.evidence.filter((r) => r.status === "above-goal");

/** Starts the goal, tries to sign, and checks the claim step agrees with the answer. */
const startAndSign = async (again: MeasuredAgain = {}) => {
  if (!h.goal) await startDryingGoal("i1", START);
  const res = await certifyDryingGoal("i1", undefined, again);
  expect((await guard()).passed).toBe(res.status === "ACHIEVED");
  return res;
};

const START = { targetCategory: "Category 1", targetClass: "Class 2" };

beforeEach(() => {
  h.goal = null;
  h.history = [];
  h.rooms = [];
  h.arriving = null;
  h.looked = false;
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
    expect(await wetPoints()).toMatchObject([{ location: "Kitchen", moistureLevel: 30, goal: 12 }]);
    expect(h.goal).toMatchObject({ goalAchieved: false, signedOffBy: null });
    expect((await guard()).passed).toBe(false);
  });

  it("a sign-off held by someone who has since signed out is never sent (RA-8804)", async () => {
    await startDryingGoal("i1", START);
    const version = (await loadDryingGoal("i1"))!.evidenceVersion;
    const gone = { owner: null, epoch: beginCapture().epoch - 1 };
    await expect(sendSignOff("i1", version, {}, gone)).rejects.toThrow(/Nothing was signed/);
    expect(h.goal).toMatchObject({ goalAchieved: false, signedOffBy: null });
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
    expect(await wetPoints()).toMatchObject([{ location: "Bath", moistureLevel: 30 }]);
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
    expect(await wetPoints()).toMatchObject([{ location: "Hall", depth: "Deep", moistureLevel: 30 }]);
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
      finalReadingsSnapshot: { evidence: [{ location: "Study" }, { location: "Hall" }] },
    });
  });

  it.each([
    ["corrected", (r: Row) => (r.moistureLevel = 11)],
    ["withdrawn", (r: Row) => (r.invalidatedAt = new Date())],
    ["moved to another place", (r: Row) => (r.location = "Kitchen")],
    ["moved to another depth", (r: Row) => (r.depth = "Subsurface")],
    ["moved to another room", (r: Row) => (r.sketchRoomId = "room-2")],
    ["sorted into another area", (r: Row) => (r.affectedArea = "Laundry")],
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
    const res = await sendSignOff("i1", evidenceVersion, {}, beginCapture());
    expect(res.status).toBe("IN_PROGRESS");
    expect(res.message).toMatch(/changed while you were signing/);
    expect(h.arriving).toBeNull();
    expect(h.goal).toMatchObject({ goalAchieved: false, signedOffBy: null });
    expect(h.history).toHaveLength(0);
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

describe("only the very same point is replaced by a later reading", () => {
  const early = { recordedAt: new Date(0), createdAt: new Date(0) };
  const up = { sketchRoomId: "up", sketchRoom: { name: "Lounge", floorNumber: 1 } };
  const lounge = (over: Row) => reading({ location: "Lounge", ...over });

  it.each<[string, Row]>([
    ["with no pin", {}],
    ["at the very same pin", { mapX: 0.2, mapY: 0.5 }],
    ["in the same linked room", up],
  ])("a repeat %s replaces the wet one, with nothing to answer", async (_what, where) => {
    h.readings.push(lounge({ ...where, moistureLevel: 30, ...early }), lounge(where));
    expect((await startAndSign()).status).toBe("ACHIEVED");
  });

  it.each<[string, Row, Row]>([
    ["a hair away on the plan", { mapX: 0.2, mapY: 0.5 }, { mapX: 0.201, mapY: 0.5 }],
    ["with no pin", { mapX: 0.2, mapY: 0.5 }, {}],
    ["with no room link", up, {}],
    ["elsewhere in the same room", up, { ...up, location: "Lounge, north wall" }],
  ])("a later reading %s clears it only when the signer says it is the same point", async (_what, first, then) => {
    const [wet, dry] = [lounge({ ...first, moistureLevel: 30, ...early }), lounge(then)];
    h.readings.push(wet, dry);
    const held = await startAndSign();
    expect(held.status).toBe("IN_PROGRESS");
    expect(held.message).toContain(MEASURED_AGAIN_NEEDED);
    expect(await wetPoints()).toMatchObject([{ id: wet.id, later: [dry.id] }]);

    const again = { [wet.id as string]: dry.id as string };
    const signed = await startAndSign(again);
    expect(signed.status).toBe("ACHIEVED");
    // The wet reading isn't counted as one that met its goal.
    expect(signed.message).toMatch(/^All 2 moisture readings are at or below.* 1 earlier reading\(s\) above goal were measured again\.$/);
    // The answer is part of the record, beside the reading it is about.
    expect(h.goal!.finalReadingsSnapshot).toMatchObject({
      measuredAgain: again,
      evidence: expect.arrayContaining([
        expect.objectContaining({ id: wet.id, status: "measured-again", measuredAgainBy: dry.id }),
      ]),
    });
  });

  it.each<[string, Row]>([
    ["another room", { sketchRoomId: "down", sketchRoom: { name: "Lounge", floorNumber: 0 } }],
    ["another material", { ...up, surfaceType: "concrete", moistureLevel: 1 }],
    ["another depth", { ...up, depth: "Deep" }],
    ["the other meter scale", { ...up, unit: "WME" }],
    ["before the wet one", { ...up, mapX: 0.9, recordedAt: new Date(-1) }],
    ["while still wet", { ...up, mapX: 0.9, moistureLevel: 20 }],
  ])("a reading from %s is never accepted as the same point", async (_what, then) => {
    const [wet, other] = [lounge({ ...up, moistureLevel: 30, ...early }), lounge({ ...up, ...then })];
    h.readings.push(wet, other);
    expect((await startAndSign({ [wet.id as string]: other.id as string })).status).toBe("IN_PROGRESS");
    expect((await wetPoints()).find((r) => r.id === wet.id)).toMatchObject({ later: [] });
  });

  it("a wet reading replaced with no pin is shown to the signer and kept with the sign-off", async () => {
    const [wet, dry] = [lounge({ moistureLevel: 30, ...early }), lounge({})];
    h.readings.push(wet, dry);
    await startDryingGoal("i1", START);
    const shown = (await loadDryingGoal("i1"))!.evidence.find((r) => r.id === dry.id);
    expect(shown).toMatchObject({ status: "at-goal", replaced: [{ id: wet.id, moistureLevel: 30 }] });
    expect((await certifyDryingGoal("i1")).status).toBe("ACHIEVED");
    expect(JSON.stringify(h.goal!.finalReadingsSnapshot)).toContain(wet.id as string);
  });

  it("readings sorted into different areas after a sign-off are no longer one point", async () => {
    const [wet, dry] = [lounge({ moistureLevel: 30, ...early }), lounge({})];
    h.readings.push(wet, dry);
    expect((await startAndSign()).status).toBe("ACHIEVED");
    wet.affectedArea = "Upstairs";
    dry.affectedArea = "Downstairs";
    expect((await guard()).passed).toBe(false);
    expect(await wetPoints()).toMatchObject([{ id: wet.id, later: [] }]);
  });

  it("one later reading can't answer for two rooms", async () => {
    const at = (sketchRoomId: string, floorNumber: number) => ({ sketchRoomId, sketchRoom: { name: "Lounge", floorNumber } });
    const wet = [at("up", 1), at("down", 0)].map((where) => lounge({ ...where, moistureLevel: 30, ...early }));
    const [first, second] = [lounge({}), lounge({ mapX: 0.4, mapY: 0.4 })];
    h.readings.push(...wet, first, second);
    const [a, b] = wet.map(({ id }) => id as string);
    const held = await startAndSign({ [a]: first.id as string, [b]: first.id as string });
    expect(held.status).toBe("IN_PROGRESS");
    expect(held.message).toContain(MEASURED_AGAIN_SHARED);
    expect((await startAndSign({ [a]: first.id as string, [b]: second.id as string })).status).toBe("ACHIEVED");
  });

  it("one later reading can't clear two areas, one of them without being asked", async () => {
    const [north, south] = [
      lounge({ affectedArea: "North", moistureLevel: 30, ...early }),
      lounge({ affectedArea: "South", mapX: 0.5, mapY: 0.5, moistureLevel: 30, ...early }),
    ];
    const dry = lounge({});
    h.readings.push(north, south, dry);
    const answer = { [south.id as string]: dry.id as string };
    const held = await startAndSign(answer);
    expect(held.status).toBe("IN_PROGRESS");
    expect(held.message).toContain(MEASURED_AGAIN_SHARED);
    north.affectedArea = "South";
    expect((await startAndSign(answer)).status).toBe("ACHIEVED");
  });

  it("names an earlier wet area that a wetter visit in between would hide", async () => {
    const bath = lounge({ affectedArea: "Bath", moistureLevel: 40, recordedAt: new Date(0) });
    const between = lounge({ moistureLevel: 30, recordedAt: new Date(1000) });
    const dry = lounge({ mapX: 0.2, mapY: 0.4 });
    h.readings.push(bath, between, dry);
    await startDryingGoal("i1", START);
    const shown = (await loadDryingGoal("i1"))!.evidence.find((r) => r.id === between.id);
    expect(shown).toMatchObject({ status: "above-goal", replaced: [{ id: bath.id, area: "Bath", moistureLevel: 40 }] });
    expect((await startAndSign({ [between.id as string]: dry.id as string })).status).toBe("ACHIEVED");
    expect(JSON.stringify(h.goal!.finalReadingsSnapshot)).toContain(bath.id as string);
  });

  it("a reading marked as both reference and monitoring point never sets its own goal", async () => {
    h.readings.push(reading({ isBaseline: true, isMonitoringPoint: true, moistureLevel: 39 }));
    const res = await startAndSign();
    expect(res.status).toBe("IN_PROGRESS");
    expect(res.message).toContain(REFERENCE_ALSO_MEASURED);
    expect(await wetPoints()).toMatchObject([{ moistureLevel: 39, goal: 12 }]);
  });

  it("two earlier visits to one point can share the later reading", async () => {
    const wet = [0.2, 0.21].map((mapX) => lounge({ ...up, mapX, mapY: 0.5, moistureLevel: 30, ...early }));
    const dry = lounge({ ...up, mapX: 0.22, mapY: 0.5 });
    h.readings.push(...wet, dry);
    const again = Object.fromEntries(wet.map(({ id }) => [id, dry.id])) as MeasuredAgain;
    expect((await startAndSign(again)).status).toBe("ACHIEVED");
  });

  it("a sign-off sent with no answers never reuses the ones from the last signature", async () => {
    const [wet, dry] = [lounge({ ...up, mapX: 0.2, mapY: 0.5, moistureLevel: 30, ...early }), lounge({ ...up, mapX: 0.21, mapY: 0.5 })];
    h.readings.push(wet, dry);
    expect((await startAndSign({ [wet.id as string]: dry.id as string })).status).toBe("ACHIEVED");
    dry.mapX = 0.9;
    const evidenceVersion = (await loadDryingGoal("i1"))!.evidenceVersion;
    const res = await fetch("/api/inspections/i1/drying-goal", {
      method: "PUT",
      body: JSON.stringify({ signedOffBy: true, evidenceVersion }),
    });
    expect(await res.json()).toMatchObject({ status: "IN_PROGRESS" });
    expect((await guard()).passed).toBe(false);
  });

  it("an answer naming a reading that isn't on the job clears nothing", async () => {
    const wet = lounge({ moistureLevel: 30 });
    h.readings.push(wet);
    expect((await startAndSign({ [wet.id as string]: "made-up" })).status).toBe("IN_PROGRESS");
  });

  it.each(['{"measuredAgain":[]}', '{"measuredAgain":{"a":1}}', '{"measuredAgain":"a"}'])(
    "%s is refused",
    async (body) => {
      await startDryingGoal("i1", START);
      const res = await fetch("/api/inspections/i1/drying-goal", { method: "PUT", body });
      expect(res.status).toBe(400);
    },
  );
});

describe("two rooms with the same name", () => {
  const early = { recordedAt: new Date(0), createdAt: new Date(0) };
  const landing = (over: Row) => reading({ location: "Landing", ...over });

  it("a dry visit that doesn't say which room never clears a wet one on its own", async () => {
    h.rooms = ["Landing", "landing "];
    const [wet, dry] = [landing({ moistureLevel: 30, ...early }), landing({})];
    h.readings.push(wet, dry);
    expect((await startAndSign()).status).toBe("IN_PROGRESS");
    expect(await wetPoints()).toMatchObject([{ id: wet.id }]);
    expect((await startAndSign({ [wet.id as string]: dry.id as string })).status).toBe("ACHIEVED");
  });

  it.each(["Landing: west", "Landing (west)", "Landing/west"])("%s still names the Landing", async (location) => {
    h.rooms = ["Landing", "Landing"];
    const wet = landing({ location, moistureLevel: 30, ...early });
    h.readings.push(wet, landing({ location }));
    expect((await startAndSign()).status).toBe("IN_PROGRESS");
    expect(await wetPoints()).toMatchObject([{ id: wet.id }]);
  });

  it("a second room given the same name later ends the sign-off", async () => {
    h.rooms = ["Landing"];
    h.readings.push(landing({ moistureLevel: 30, ...early }), landing({}));
    expect((await startAndSign()).status).toBe("ACHIEVED");
    h.rooms.push("Landing");
    expect((await guard()).passed).toBe(false);
  });
});

describe("what a reading is compared with", () => {
  const wall = (over: Row) => reading({ location: "Wall", surfaceType: "plasterboard", ...over });

  it("the newest reference of the same material and scale sets the goal", async () => {
    h.readings.push(
      wall({ isBaseline: true, moistureLevel: 14, unit: "WME", recordedAt: new Date(0) }),
      wall({ isBaseline: true, moistureLevel: 12, unit: "WME" }),
      wall({ isBaseline: true, moistureLevel: 1, unit: "PERCENT_MC" }),
      wall({ moistureLevel: 13, unit: "WME" }),
      wall({ moistureLevel: 1.2, unit: "PERCENT_MC" }),
    );
    h.readings[0].unit = h.readings[1].unit = "WME";
    expect((await startAndSign()).status).toBe("IN_PROGRESS");
    expect(await wetPoints()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ moistureLevel: 13, goal: 12, basis: "reference" }),
        expect.objectContaining({ moistureLevel: 1.2, goal: 1, basis: "reference" }),
      ]),
    );
  });

  it("a reference on the other scale is never used, and nor is the guide in its place", async () => {
    for (const row of h.readings) row.unit = "WME";
    // 1.2 is under the plasterboard guide, so only the missing reference stops it.
    h.readings.push(
      wall({ isBaseline: true, moistureLevel: 12, unit: "WME" }),
      wall({ moistureLevel: 1.2, unit: "PERCENT_MC" }),
    );
    const res = await startAndSign();
    expect(res.status).toBe("IN_PROGRESS");
    expect(res.message).toContain(REFERENCE_NEEDED);
  });

  it("a reading with no scale can't be compared once both are in use", async () => {
    Object.assign(h.readings[0], { unit: "WME" });
    h.readings.push(
      wall({ isBaseline: true, moistureLevel: 1, unit: "PERCENT_MC" }),
      wall({ moistureLevel: 0.5, unit: null }),
    );
    const res = await startAndSign();
    expect(res.status).toBe("IN_PROGRESS");
    expect(res.message).toContain(SCALE_NOT_RECORDED);
  });

  it.each(["WME", "PERCENT_MC"])("nor once only %s is in use", async (unit) => {
    for (const row of h.readings) row.unit = unit;
    h.readings.push(reading({ location: "Lounge", moistureLevel: 9, unit: null }));
    const res = await startAndSign();
    expect(res.status).toBe("IN_PROGRESS");
    expect(res.message).toContain(SCALE_NOT_RECORDED);
  });

  it("withdrawing the only reading with a scale doesn't make the others comparable", async () => {
    for (const row of h.readings) row.unit = null;
    h.readings.push(reading({ location: "Lounge", unit: "WME", invalidatedAt: new Date() }));
    const res = await startAndSign();
    expect(res.status).toBe("IN_PROGRESS");
    expect(res.message).toContain(SCALE_NOT_RECORDED);
  });

  it("the guide's own label can't slip past a reference on the other scale", async () => {
    for (const row of h.readings) row.unit = "WME";
    h.readings.push(
      reading({ location: "Lounge", surfaceType: "Timber / Hardwood", moistureLevel: 18, unit: "PERCENT_MC" }),
    );
    const res = await startAndSign();
    expect(res.status).toBe("IN_PROGRESS");
    expect(res.message).toContain(REFERENCE_NEEDED);
  });

  it("the guide never stands in for a reference nobody recorded a scale for", () => {
    const row = (id: string, over: Partial<DryingReading>) =>
      ({ id, location: "Lounge", surfaceType: "timber", depth: null, moistureLevel: 12, unit: "PERCENT_MC", isBaseline: false, isMonitoringPoint: true, recordedAt: new Date("2026-11-02T00:00:00Z"), invalidatedAt: null, sketchRoomId: null, affectedArea: null, mapX: null, mapY: null, ...over }) as DryingReading;
    const reading = row("m", {});
    const ref = (unit: string | null) =>
      row("r", { location: "Hall", isBaseline: true, isMonitoringPoint: false, moistureLevel: 9, unit });
    const status = (...rows: DryingReading[]) => judgeDrying({ rows, sharedRoomNames: [] }, null).points[0].status;
    expect(status(reading)).toBe("at-goal");
    expect(status(reading, ref(null))).toBe("not-compared");
    expect(status(reading, ref("PERCENT_MC"))).toBe("above-goal");
  });

  it("a reference with no scale doesn't count once both are in use", async () => {
    h.readings = [
      reading({ location: "Study", isBaseline: true, moistureLevel: 12, unit: null }),
      reading({ isMonitoringPoint: true, unit: "WME" }),
      reading({ location: "Bath", unit: "PERCENT_MC" }),
    ];
    expect((await startAndSign()).message).toContain(REFERENCE_MISSING);
  });

  it.each([
    "Faux timber", "Imitation timber", "Timber-look tile", "Woodgrain tile", "Hardwood-look tile",
    "Plywood", "Drywall", "Other wall", "Other", "",
  ])("%j has no guide value, so it needs a reference of its own", async (surfaceType) => {
    h.readings.push(reading({ location: "Lounge", surfaceType, moistureLevel: 0.1 }));
    const res = await startAndSign();
    expect(res.status).toBe("IN_PROGRESS");
    expect(res.message).toContain(REFERENCE_NEEDED);
    if (!surfaceType) return;
    h.readings.push(reading({ location: "Study", surfaceType, moistureLevel: 1, isBaseline: true }));
    expect((await startAndSign()).status).toBe("ACHIEVED");
  });

  it("the guide's own label is the same material as its reference", async () => {
    h.readings.push(reading({ location: "Lounge", surfaceType: "Timber / Hardwood", moistureLevel: 18 }));
    expect((await startAndSign()).status).toBe("IN_PROGRESS");
    expect(await wetPoints()).toMatchObject([{ moistureLevel: 18, goal: 12, basis: "reference" }]);
  });

  it("the guide is a moisture content, so a WME reading needs its own reference", async () => {
    h.readings = [
      reading({ location: "Study", surfaceType: "brick", isBaseline: true }),
      reading({ moistureLevel: 18, unit: "WME", isMonitoringPoint: true }),
    ];
    expect((await startAndSign()).message).toContain(REFERENCE_NEEDED);
  });

  it("a material the guide names is held to the guide when it has no reference", async () => {
    h.readings.push(reading({ location: "Lounge", surfaceType: "Concrete", moistureLevel: 40 }));
    await startAndSign();
    expect(await wetPoints()).toMatchObject([
      { surfaceType: "Concrete", basis: "guide", goal: getDryStandard("concrete").dryThreshold },
    ]);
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

  it("withdrawing a reading that no longer mattered still needs a new sign-off", async () => {
    h.readings.unshift(reading({ moistureLevel: 30, recordedAt: new Date(0), createdAt: new Date(0) }));
    expect((await startAndSign()).status).toBe("ACHIEVED");
    h.readings[0].invalidatedAt = new Date();
    expect((await guard()).reason).toMatch(/Sign off again/);
  });

  it("a room given another name needs a new sign-off", async () => {
    Object.assign(h.readings[1], { sketchRoomId: "s1", sketchRoom: { name: "Hall", floorNumber: 0 } });
    expect((await startAndSign()).status).toBe("ACHIEVED");
    h.readings[1].sketchRoom = { name: "Den", floorNumber: 0 };
    expect((await guard()).passed).toBe(false);
  });

  it("a refusal names the readings it is about", async () => {
    h.readings.push(reading({ location: "Kitchen", moistureLevel: 30 }));
    await startDryingGoal("i1", START);
    const { evidenceVersion } = (await loadDryingGoal("i1"))!;
    expect(await certifyDryingGoal("i1")).toMatchObject({ status: "IN_PROGRESS", evidenceVersion });
  });
});

it("a gateway's message about a lost reply still says to check first", async () => {
  const sent = vi.fn(async () => Response.json({ message: "Upstream timed out" }, { status: 504 }));
  vi.stubGlobal("fetch", sent);
  await expect(sendSignOff("i1", "v1", {}, beginCapture())).rejects.toBeInstanceOf(OutcomeUnknownError);
  expect(sent).toHaveBeenCalledTimes(1);
});

describe("readings with the same time", () => {
  it.each([[[10, 30]], [[30, 10]]])("%j counts as wet, whichever is listed first", async (levels) => {
    const recordedAt = new Date();
    // The second one reached the server later, which proves nothing.
    h.readings.push(...levels.map((moistureLevel, i) => reading({ location: "Bath", moistureLevel, recordedAt, createdAt: new Date(recordedAt.getTime() + i) })));
    await startDryingGoal("i1", START);
    expect((await certifyDryingGoal("i1")).status).toBe("IN_PROGRESS");
    expect(await wetPoints()).toMatchObject([{ moistureLevel: 30 }]);
  });

  it.each([[[9, 12]], [[12, 9]]])("references %j use the stricter goal", async (levels) => {
    const recordedAt = new Date();
    h.readings = levels.map((moistureLevel, i) => reading({ moistureLevel, isBaseline: true, recordedAt, createdAt: new Date(recordedAt.getTime() + i) }));
    h.readings.push(reading({ location: "Hall", moistureLevel: 10, isMonitoringPoint: true }));
    await startDryingGoal("i1", START);
    expect((await certifyDryingGoal("i1")).status).toBe("IN_PROGRESS");
    expect(await wetPoints()).toMatchObject([{ goal: 9 }]);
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
    await expect(sendSignOff("i1", evidenceVersion, {}, beginCapture())).rejects.toBeInstanceOf(OutcomeUnknownError);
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

describe("the record of a sign-off", () => {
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
