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
  inspection: { findFirst: async () => ({ id: "i1", moistureReadings: h.readings }) },
  auditLog: { create: async ({ data }: { data: Row }) => void h.history.push(data) },
  moistureReading: {
    findMany: async () => h.readings,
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
import { certifyDryingGuard } from "@/lib/progress/guards/drying";
import {
  DRYING_CATEGORIES,
  OutcomeUnknownError,
  agreedOption,
  certifyDryingGoal,
  loadDryingGoal,
  startDryingGoal,
} from "../client";

const reading = (over: Row): Row => ({
  id: Math.random().toString(36),
  location: "Hall",
  surfaceType: "timber",
  depth: "Surface",
  sketchRoomId: null,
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

const START = { targetCategory: "Category 1", targetClass: "Class 2" };

beforeEach(() => {
  h.goal = null;
  h.history = [];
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
    ["the goal number stays the same", { moistureLevel: getDryStandard("timber").dryThreshold }],
    ["it was taken on another material", { surfaceType: "concrete" }],
  ])("withdrawing the reference ends the sign-off even when %s", async (_what, reference) => {
    Object.assign(h.readings[0], reference);
    await startDryingGoal("i1", START);
    await certifyDryingGoal("i1");
    h.readings[0].invalidatedAt = new Date();
    expect((await loadDryingGoal("i1"))?.signOffCurrent).toBe(false);
    const again = await certifyDryingGoal("i1");
    expect(again.status).toBe("IN_PROGRESS");
    expect(again.message).toMatch(/reference reading/);
    expect((await guard()).passed).toBe(false);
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

    expect((await certifyDryingGoal("i1")).status).toBe("ACHIEVED");
    expect((await guard()).passed).toBe(true);
    expect(h.history).toHaveLength(1);
    expect(JSON.parse(h.history[0].previousValue as string)).toMatchObject({
      signedOffBy: "manager_1",
      finalReadingsSnapshot: [{ location: "Hall" }],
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

describe("two rooms with the same name", () => {
  const old = { recordedAt: new Date(0), createdAt: new Date(0) };
  const hall = (over: Row) => reading({ location: "Landing", ...over });

  it.each([
    ["the other room is read dry later", [hall({ sketchRoomId: "up", moistureLevel: 30, ...old }), hall({ sketchRoomId: "down" })]],
    ["a later dry reading doesn't say which room", [
      hall({ sketchRoomId: "up", moistureLevel: 30, ...old }),
      hall({ sketchRoomId: "down", ...old }),
      hall({}),
    ]],
  ])("a wet room still stops the sign-off when %s", async (_what, rows) => {
    h.readings.push(...rows);
    await startDryingGoal("i1", START);
    const res = await certifyDryingGoal("i1");
    expect(res.status).toBe("IN_PROGRESS");
    expect(res.failingReadings).toMatchObject([{ location: "Landing", moistureLevel: 30 }]);
  });

  it("with one room of that name, a later reading replaces the earlier one, linked or not", async () => {
    h.readings.push(hall({ moistureLevel: 30, ...old }), hall({ sketchRoomId: "up" }));
    await startDryingGoal("i1", START);
    expect((await certifyDryingGoal("i1")).status).toBe("ACHIEVED");
  });
});

describe("a body that is not an object", () => {
  it.each(["null", "[]", "5"])("%s is refused with a reason", async (body) => {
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
    const server = globalThis.fetch;
    vi.stubGlobal("fetch", async (...args: Parameters<typeof fetch>) => {
      await server(...args);
      throw new TypeError("network");
    });
    await expect(certifyDryingGoal("i1")).rejects.toBeInstanceOf(OutcomeUnknownError);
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
