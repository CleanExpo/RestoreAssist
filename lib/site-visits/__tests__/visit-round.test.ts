import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  evaluateVisitRound,
  parseNewPoint,
  pointLabel,
  pointsDueOnVisit,
  type PointForRound,
} from "../visit-round";

// ─── In-memory job for the write helpers ─────────────────────────────────────
type Point = PointForRound & { inspectionId: string; material: string };
type Reading = { id: string; inspectionId: string; pointId: string; siteVisitId: string; moistureLevel: number; invalidatedAt: Date | null };
type Outcome = { siteVisitId: string; pointId: string; outcome: string };

const db = vi.hoisted(() => ({
  visit: { id: "v2", visitNumber: 2, submittedAt: null as Date | null },
  points: [] as Point[],
  readings: [] as Reading[],
  outcomes: [] as Outcome[],
  audits: [] as string[],
}));

const matches = (row: Record<string, unknown>, where: Record<string, unknown>) =>
  Object.entries(where).every(([k, v]) => {
    if (v && typeof v === "object" && "not" in (v as object)) return row[k] !== (v as { not: unknown }).not;
    return row[k] === v;
  });

const tx = {
  inspection: { findUnique: async () => ({ status: "IN_PROGRESS" }) },
  siteVisit: { findFirst: async () => ({ ...db.visit }) },
  moisturePoint: {
    findFirst: async ({ where }: { where: Record<string, unknown> }) => db.points.find((p) => matches(p, where)) ?? null,
    update: async ({ where, data }: { where: { id: string }; data: Partial<Point> }) =>
      Object.assign(db.points.find((p) => p.id === where.id)!, data),
    updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Partial<Point> }) => {
      const hit = db.points.filter((p) => matches(p, where));
      hit.forEach((p) => Object.assign(p, data));
      return { count: hit.length };
    },
  },
  moistureReading: {
    findFirst: async ({ where }: { where: Record<string, unknown> }) => db.readings.find((r) => matches(r, where)) ?? null,
    count: async ({ where }: { where: Record<string, unknown> }) => db.readings.filter((r) => matches(r, where)).length,
    update: async ({ where, data }: { where: { id: string }; data: Partial<Reading> }) =>
      Object.assign(db.readings.find((r) => r.id === where.id)!, data),
  },
  siteVisitPointOutcome: {
    deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
      const before = db.outcomes.length;
      db.outcomes = db.outcomes.filter((o) => !matches(o, where));
      return { count: before - db.outcomes.length };
    },
    upsert: async ({ create, update }: { create: Outcome; update: Partial<Outcome> }) => {
      const o = db.outcomes.find((x) => x.siteVisitId === create.siteVisitId && x.pointId === create.pointId);
      if (o) Object.assign(o, update);
      else db.outcomes.push({ siteVisitId: create.siteVisitId, pointId: create.pointId, outcome: create.outcome });
    },
  },
  auditLog: { create: async ({ data }: { data: { action: string } }) => db.audits.push(data.action) },
};

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  writeWithinInspectionScope: (_s: unknown, _d: unknown, work: (t: unknown) => Promise<unknown>) => work(tx),
}));
vi.mock("@/lib/capture/moisture-reading-writer", () => ({
  createMoistureReadingInTransaction: async (_tx: unknown, { data }: { data: Reading }) => {
    const r = { ...data, id: `r${db.readings.length + 1}`, invalidatedAt: null };
    db.readings.push(r);
    return r;
  },
}));

import { clearPointOutcome, saveReading, setPointOutcome } from "../visit-round-writes";

const base = { inspectionId: "insp_1", visitId: "v2", userId: "tech_1", now: new Date() };
const SCOPE = { id: "insp_1" };

beforeEach(() => {
  db.visit = { id: "v2", visitNumber: 2, submittedAt: null };
  db.points = [
    { id: "p1", inspectionId: "insp_1", room: "Hallway", position: "north wall", material: "plasterboard", status: "ACTIVE", closedInVisitId: null },
    { id: "p2", inspectionId: "insp_1", room: "Laundry", position: null, material: "timber", status: "REMOVED", closedInVisitId: "v1" },
  ];
  db.readings = [];
  db.outcomes = [];
  db.audits = [];
});

// ─── Pure rules ──────────────────────────────────────────────────────────────
describe("the round rule", () => {
  const pts: PointForRound[] = [
    { id: "a", room: "Hallway", position: "north wall", status: "ACTIVE", closedInVisitId: null },
    { id: "b", room: "Kitchen", position: null, status: "REMOVED", closedInVisitId: "v2" },
    { id: "c", room: "Laundry", position: null, status: "STOPPED", closedInVisitId: "v1" },
  ];

  it("asks for points still measured and points closed on this visit, not earlier ones", () => {
    expect(pointsDueOnVisit(pts, "v2").map((p) => p.id)).toEqual(["a", "b"]);
  });

  it("names each point missing both a reading and a reason", () => {
    expect(evaluateVisitRound(pts, "v2", new Set(), new Set(["b"]))).toEqual([
      { field: "point:a", label: "Hallway · north wall: reading or reason" },
    ]);
    expect(evaluateVisitRound(pts, "v2", new Set(["a"]), new Set(["b"]))).toEqual([]);
  });

  it("asks nothing of a job without points", () => {
    expect(evaluateVisitRound([], "v2", new Set(), new Set())).toEqual([]);
  });

  it("labels a point without a position by its room", () => {
    expect(pointLabel({ room: "Kitchen", position: "  " })).toBe("Kitchen");
  });

  it("parses a new point and refuses bad values", () => {
    expect(parseNewPoint({ room: " Hallway ", material: "plasterboard", dryTarget: 16, moistureLevel: 28 })).toEqual({
      ok: true,
      data: { room: "Hallway", position: null, material: "plasterboard", dryTarget: 16, sketchRoomId: null, moistureLevel: 28 },
    });
    expect(parseNewPoint({ material: "x" })).toMatchObject({ ok: false });
    expect(parseNewPoint({ room: "a", material: "x", moistureLevel: 140 })).toMatchObject({ ok: false });
    expect(parseNewPoint({ room: "a", material: "x", dryTarget: "16" })).toMatchObject({ ok: false });
  });
});

// ─── Writes ──────────────────────────────────────────────────────────────────
describe("saving a reading", () => {
  it("links the reading to its point and this visit", async () => {
    const res = await saveReading(SCOPE, { ...base, pointId: "p1", moistureLevel: 19 });
    expect(res).toMatchObject({ ok: true, value: { moistureLevel: 19, changed: true } });
    expect(db.readings[0]).toMatchObject({
      pointId: "p1",
      siteVisitId: "v2",
      moistureLevel: 19,
      location: "Hallway · north wall",
      surfaceType: "plasterboard",
      isMonitoringPoint: true,
    });
  });

  it("changes today's reading on a second save instead of adding one", async () => {
    await saveReading(SCOPE, { ...base, pointId: "p1", moistureLevel: 19 });
    await saveReading(SCOPE, { ...base, pointId: "p1", moistureLevel: 21 });
    expect(db.readings).toHaveLength(1);
    expect(db.readings[0].moistureLevel).toBe(21);
    expect(db.audits).toContain("Moisture reading changed");
  });

  it("replaces 'No access today' for this visit", async () => {
    db.outcomes.push({ siteVisitId: "v2", pointId: "p1", outcome: "NO_ACCESS" });
    await saveReading(SCOPE, { ...base, pointId: "p1", moistureLevel: 19 });
    expect(db.outcomes).toEqual([]);
  });

  it("refuses a point removed on an earlier visit", async () => {
    const res = await saveReading(SCOPE, { ...base, pointId: "p2", moistureLevel: 19 });
    expect(res).toMatchObject({ ok: false, refusal: { status: 409 } });
    expect(db.readings).toEqual([]);
  });

  it("refuses once the visit is submitted", async () => {
    db.visit.submittedAt = new Date();
    const res = await saveReading(SCOPE, { ...base, pointId: "p1", moistureLevel: 19 });
    expect(res).toMatchObject({ ok: false, refusal: { status: 409 } });
  });

  it("refuses a point from another job", async () => {
    db.points[0].inspectionId = "insp_other";
    const res = await saveReading(SCOPE, { ...base, pointId: "p1", moistureLevel: 19 });
    expect(res).toMatchObject({ ok: false, refusal: { status: 404 } });
  });
});

describe("reasons", () => {
  it("'Material removed' closes the point on this visit, and Undo reopens it", async () => {
    await setPointOutcome(SCOPE, { ...base, pointId: "p1", outcome: "MATERIAL_REMOVED" });
    expect(db.points[0]).toMatchObject({ status: "REMOVED", closedInVisitId: "v2" });
    expect(db.outcomes).toEqual([{ siteVisitId: "v2", pointId: "p1", outcome: "MATERIAL_REMOVED" }]);

    await clearPointOutcome(SCOPE, { ...base, pointId: "p1" });
    expect(db.points[0]).toMatchObject({ status: "ACTIVE", closedInVisitId: null });
    expect(db.outcomes).toEqual([]);
  });

  it("'No access today' is refused once the point has a reading today", async () => {
    await saveReading(SCOPE, { ...base, pointId: "p1", moistureLevel: 19 });
    const res = await setPointOutcome(SCOPE, { ...base, pointId: "p1", outcome: "NO_ACCESS" });
    expect(res).toMatchObject({ ok: false, refusal: { status: 409 } });
  });

  it("switching from 'Dry' to 'No access' reopens the point", async () => {
    await setPointOutcome(SCOPE, { ...base, pointId: "p1", outcome: "DRY_STOPPED" });
    expect(db.points[0].status).toBe("STOPPED");
    await setPointOutcome(SCOPE, { ...base, pointId: "p1", outcome: "NO_ACCESS" });
    expect(db.points[0]).toMatchObject({ status: "ACTIVE", closedInVisitId: null });
  });

  it("Undo never reopens a point closed on an earlier visit", async () => {
    const res = await clearPointOutcome(SCOPE, { ...base, pointId: "p2" });
    expect(res).toMatchObject({ ok: false, refusal: { status: 409 } });
    expect(db.points[1]).toMatchObject({ status: "REMOVED", closedInVisitId: "v1" });
  });
});
