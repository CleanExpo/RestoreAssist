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
}));

const goalTable = {
  findUnique: async () => h.goal,
  findFirst: async () => h.goal,
  create: async ({ data }: { data: Row }) =>
    (h.goal = { id: "g1", startedAt: new Date(Date.now() - 3 * 864e5), signedOffBy: null, ...data }),
  updateMany: async ({ data }: { data: Row }) => {
    if (!h.goal || h.goal.goalAchieved) return { count: 0 };
    Object.assign(h.goal, data);
    return { count: 1 };
  },
};
const db = {
  dryingGoalRecord: goalTable,
  inspection: { findFirst: async () => ({ id: "i1", moistureReadings: h.readings }) },
  moistureReading: {
    findMany: async () => h.readings,
    count: async ({ where }: { where: Row }) =>
      h.readings.filter((r) =>
        "isBaseline" in where ? r.isBaseline : r.isMonitoringPoint,
      ).length,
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
import { certifyDryingGuard } from "@/lib/progress/guards/drying";
import {
  DRYING_CATEGORIES,
  agreedOption,
  certifyDryingGoal,
  loadDryingGoal,
  startDryingGoal,
} from "../client";

const reading = (over: Row): Row => ({
  id: Math.random().toString(36),
  location: "Hall",
  surfaceType: "timber",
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

  it("a goal met without the sign-off still holds the claim", async () => {
    await startDryingGoal("i1", START);
    Object.assign(h.goal!, { goalAchieved: true });
    expect((await guard()).reason).toMatch(/signed off/);
  });
});

describe("agreedOption", () => {
  it("fills in only what every area agrees on", () => {
    expect(agreedOption(["Category 2", "2"], DRYING_CATEGORIES)).toBe("Category 2");
    expect(agreedOption(["Category 2", "Category 3"], DRYING_CATEGORIES)).toBe("");
    expect(agreedOption(["Category 2", null], DRYING_CATEGORIES)).toBe("");
    expect(agreedOption([], DRYING_CATEGORIES)).toBe("");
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
