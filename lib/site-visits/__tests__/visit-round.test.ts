import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  evaluateVisitRound,
  parseNewPoint,
  pointLabel,
  pointsDueOnVisit,
  pointsOnVisitNumber,
  statusOnVisitNumber,
  type PointForRound,
} from "../visit-round";

// ─── In-memory job for the write helpers ─────────────────────────────────────
type Point = PointForRound & { inspectionId: string; material: string; dryTarget?: number | null };
type Reading = { id: string; inspectionId: string; pointId: string; siteVisitId: string; moistureLevel: number; invalidatedAt: Date | null };
type Outcome = { siteVisitId: string; pointId: string; outcome: string; clearedAt?: Date | null };

const db = vi.hoisted(() => ({
  visit: { id: "v2", visitNumber: 2, submittedAt: null as Date | null },
  points: [] as Point[],
  readings: [] as Reading[],
  outcomes: [] as Outcome[],
  audits: [] as string[],
  idempotencyCompleted: [] as Array<{ key: string; responseBody: string; responseStatus?: number }>,
  idempotencyLost: false,
}));

const matches = (row: Record<string, unknown>, where: Record<string, unknown>) =>
  Object.entries(where).every(([k, v]) => {
    if (v && typeof v === "object" && "not" in (v as object)) return row[k] !== (v as { not: unknown }).not;
    if (v === null) return row[k] == null;
    return row[k] === v;
  });

const tx = {
  inspection: { findUnique: async () => ({ status: "IN_PROGRESS" }) },
  siteVisit: { findFirst: async () => ({ ...db.visit }) },
  moisturePoint: {
    create: async ({ data }: { data: Omit<Point, "id" | "status" | "closedInVisitId"> }) => {
      const p = { ...data, id: `p${db.points.length + 1}`, status: "ACTIVE" as const, closedInVisitId: null };
      db.points.push(p as Point);
      return { ...p, dryTarget: null };
    },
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
    // With an orderBy (newest first) the newest pushed row comes first.
    findFirst: async ({ where, orderBy }: { where: Record<string, unknown>; orderBy?: unknown }) =>
      (orderBy ? [...db.readings].reverse() : db.readings).find((r) => matches(r, where)) ?? null,
    findMany: async ({ where }: { where: Record<string, unknown> }) => db.readings.filter((r) => matches(r, where)),
    count: async ({ where }: { where: Record<string, unknown> }) => db.readings.filter((r) => matches(r, where)).length,
    update: async ({ where, data }: { where: { id: string }; data: Partial<Reading> }) =>
      Object.assign(db.readings.find((r) => r.id === where.id)!, data),
    updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Partial<Reading> }) => {
      const hit = db.readings.filter((r) => matches(r, where));
      hit.forEach((r) => Object.assign(r, data));
      return { count: hit.length };
    },
  },
  siteVisitPointOutcome: {
    // D-028: reasons are never deleted, so the fake has no deleteMany.
    updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Partial<Outcome> }) => {
      const hit = db.outcomes.filter((o) => matches(o, where));
      hit.forEach((o) => Object.assign(o, data));
      return { count: hit.length };
    },
    upsert: async ({ create, update }: { create: Outcome; update: Partial<Outcome> }) => {
      const o = db.outcomes.find((x) => x.siteVisitId === create.siteVisitId && x.pointId === create.pointId);
      if (o) Object.assign(o, update);
      else db.outcomes.push({ siteVisitId: create.siteVisitId, pointId: create.pointId, outcome: create.outcome });
    },
  },
  auditLog: { create: async ({ data }: { data: { action: string } }) => db.audits.push(data.action) },
  dryingGoalRecord: { findUnique: async () => null },
};

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/idempotency", () => ({
  completeIdempotentSuccessInTransaction: async (a: { key: string; responseBody: string; responseStatus?: number }) => {
    if (db.idempotencyLost) return false;
    db.idempotencyCompleted.push({ key: a.key, responseBody: a.responseBody, responseStatus: a.responseStatus });
    return true;
  },
}));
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

import { addPoint, clearPointOutcome, saveReading, setPointOutcome } from "../visit-round-writes";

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
  db.idempotencyCompleted = [];
  db.idempotencyLost = false;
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

  it("shows an earlier visit's round as it stood then", () => {
    const v = (n: number) => ({ visitNumber: n });
    const history = [
      { id: "kept", room: "Hall", position: null, status: "ACTIVE" as const, closedInVisitId: null, createdInVisit: v(1), closedInVisit: null },
      { id: "added-later", room: "Hall", position: null, status: "ACTIVE" as const, closedInVisitId: null, createdInVisit: v(3), closedInVisit: null },
      { id: "removed-on-2", room: "Hall", position: null, status: "REMOVED" as const, closedInVisitId: "v2", createdInVisit: v(1), closedInVisit: v(2) },
      { id: "stopped-on-1", room: "Hall", position: null, status: "STOPPED" as const, closedInVisitId: "v1", createdInVisit: v(1), closedInVisit: v(1) },
    ];
    expect(pointsOnVisitNumber(history, 2).map((p) => p.id)).toEqual(["kept", "removed-on-2"]);
    expect(pointsOnVisitNumber(history, 1).map((p) => p.id)).toEqual(["kept", "removed-on-2", "stopped-on-1"]);
    expect(pointsOnVisitNumber(history, 3).map((p) => p.id)).toEqual(["kept", "added-later"]);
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

  it("refuses to edit a reading invalidated between the look-up and the write", async () => {
    await saveReading(SCOPE, { ...base, pointId: "p1", moistureLevel: 19 });
    // The office invalidates it just after this save reads it as valid.
    const realFindFirst = tx.moistureReading.findFirst;
    tx.moistureReading.findFirst = async (args) => {
      const found = await realFindFirst(args);
      db.readings[0].invalidatedAt = new Date();
      return found;
    };
    try {
      const res = await saveReading(SCOPE, { ...base, pointId: "p1", moistureLevel: 30 });
      expect(res).toMatchObject({ ok: false, refusal: { status: 409 } });
      expect(db.readings[0].moistureLevel).toBe(19);
    } finally {
      tx.moistureReading.findFirst = realFindFirst;
    }
  });

  it("replaces 'No access today' for this visit", async () => {
    db.outcomes.push({ siteVisitId: "v2", pointId: "p1", outcome: "NO_ACCESS" });
    await saveReading(SCOPE, { ...base, pointId: "p1", moistureLevel: 19 });
    // Kept on record, marked cleared.
    expect(db.outcomes).toEqual([{ siteVisitId: "v2", pointId: "p1", outcome: "NO_ACCESS", clearedAt: base.now }]);
    expect(db.audits).toContain("No access today replaced by a reading");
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
    expect(db.outcomes).toEqual([
      { siteVisitId: "v2", pointId: "p1", outcome: "MATERIAL_REMOVED", clearedAt: base.now },
    ]);

    // Recording it again puts the same row back in force.
    await setPointOutcome(SCOPE, { ...base, pointId: "p1", outcome: "MATERIAL_REMOVED" });
    expect(db.outcomes).toHaveLength(1);
    expect(db.outcomes[0]).toMatchObject({ pointId: "p1", outcome: "MATERIAL_REMOVED", clearedAt: null });
  });

  it("'No access today' is refused once the point has a reading today", async () => {
    await saveReading(SCOPE, { ...base, pointId: "p1", moistureLevel: 19 });
    const res = await setPointOutcome(SCOPE, { ...base, pointId: "p1", outcome: "NO_ACCESS" });
    expect(res).toMatchObject({ ok: false, refusal: { status: 409 } });
  });

  it("'Dry, monitoring stopped' needs a dry newest reading; a wet or missing one is refused", async () => {
    const none = await setPointOutcome(SCOPE, { ...base, pointId: "p1", outcome: "DRY_STOPPED" });
    expect(none).toMatchObject({ ok: false, refusal: { status: 409 } });
    await saveReading(SCOPE, { ...base, pointId: "p1", moistureLevel: 19 }); // plasterboard: wet
    const wet = await setPointOutcome(SCOPE, { ...base, pointId: "p1", outcome: "DRY_STOPPED" });
    expect(wet).toMatchObject({ ok: false, refusal: { status: 409 } });
    expect(db.points[0].status).toBe("ACTIVE");
  });

  it("uses the newest baseline for stopping and reopening even when returned first", async () => {
    const args = { ...base, pointId: "p1" };
    await saveReading(SCOPE, { ...args, moistureLevel: 0.8 });
    const baseline = { ...db.readings[0], pointId: "other", isBaseline: true, unit: "PERCENT_MC", surfaceType: "plasterboard" };
    const rows = [
      { ...baseline, id: "new", moistureLevel: 0.8, recordedAt: new Date("2026-12-02") },
      { ...baseline, id: "old", moistureLevel: 0.5, recordedAt: new Date("2026-12-01") },
    ];
    const find = vi.spyOn(tx.moistureReading, "findMany").mockResolvedValue(rows);
    try {
      await setPointOutcome(SCOPE, { ...args, outcome: "DRY_STOPPED" });
      expect(db.points[0].status).toBe("STOPPED");
      await saveReading(SCOPE, { ...args, moistureLevel: 0.9 });
      expect(db.points[0].status).toBe("ACTIVE");
      expect(find).toHaveBeenCalledTimes(2);
      for (const [query] of find.mock.calls) {
        expect(query).toMatchObject({ select: { recordedAt: true, createdAt: true } });
      }
    } finally {
      find.mockRestore();
    }
  });

  it("keeps a dry edit stopped and reopens a wet edit above the point target", async () => {
    db.points[0].dryTarget = 1;
    const args = { ...base, pointId: "p1" };
    await saveReading(SCOPE, { ...args, moistureLevel: 0.5 });
    await setPointOutcome(SCOPE, { ...args, outcome: "DRY_STOPPED" });
    await saveReading(SCOPE, { ...args, moistureLevel: 1 });
    expect(db.points[0]).toMatchObject({ status: "STOPPED", closedInVisitId: "v2" });
    expect(db.outcomes[0].clearedAt).toBeUndefined();

    await saveReading(SCOPE, { ...args, moistureLevel: 1.2 });
    expect(db.points[0]).toMatchObject({ status: "ACTIVE", closedInVisitId: null });
    expect(db.outcomes[0]).toMatchObject({ outcome: "DRY_STOPPED", clearedAt: base.now });
    expect(db.audits).toContain("Monitoring point reopened above drying goal");
  });

  it("reopens on a new wet reading after stopping against a previous visit", async () => {
    const args = { ...base, pointId: "p1" };
    await saveReading(SCOPE, { ...args, moistureLevel: 0.5 });
    db.readings[0].siteVisitId = "v1";
    await setPointOutcome(SCOPE, { ...args, outcome: "DRY_STOPPED" });
    expect(db.points[0].status).toBe("STOPPED");
    await saveReading(SCOPE, { ...args, moistureLevel: 19 });
    expect(db.points[0].status).toBe("ACTIVE");
    expect(db.outcomes[0].clearedAt).toEqual(base.now);
  });

  it("switching from 'Dry' to 'No access' reopens the point", async () => {
    db.readings.push({ id: "r_dry", inspectionId: "insp_1", pointId: "p1", siteVisitId: "v1", moistureLevel: 0.5, invalidatedAt: null, surfaceType: "plasterboard" } as never);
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

describe("adding a point", () => {
  const data = { room: "Kitchen", position: null, material: "plasterboard", dryTarget: null, sketchRoomId: null, moistureLevel: 24 };
  const idem = { key: "key-12345678", method: "POST", path: "/api/inspections/insp_1/visits/v2/points", rawBody: "{}" };

  it("completes the retry record in the same save, with the answer the route sends", async () => {
    const res = await addPoint(SCOPE, { ...base, data, idempotency: idem });
    expect(res.ok).toBe(true);
    expect(db.idempotencyCompleted).toHaveLength(1);
    expect(db.idempotencyCompleted[0]).toMatchObject({ key: "key-12345678", responseStatus: 201 });
    expect(JSON.parse(db.idempotencyCompleted[0].responseBody)).toEqual(
      JSON.parse(JSON.stringify({ data: (res as { value: unknown }).value })),
    );
    expect(db.readings).toHaveLength(1);
  });

  it("refuses, so the save rolls back, when the retry record was lost", async () => {
    db.idempotencyLost = true;
    const res = await addPoint(SCOPE, { ...base, data, idempotency: idem });
    expect(res).toMatchObject({ ok: false, refusal: { status: 409 } });
  });

  it("needs no retry record without a key", async () => {
    const res = await addPoint(SCOPE, { ...base, data: { ...data, moistureLevel: null } });
    expect(res.ok).toBe(true);
    expect(db.idempotencyCompleted).toEqual([]);
    expect(db.readings).toEqual([]);
  });
});

describe("statusOnVisitNumber: a past visit shows the point as it stood then", () => {
  const removedOn3 = { status: "REMOVED", closedInVisit: { visitNumber: 3 } };
  it("removed on visit 3 is ACTIVE on visits 1 and 2", () => {
    expect(statusOnVisitNumber(removedOn3, 1)).toBe("ACTIVE");
    expect(statusOnVisitNumber(removedOn3, 2)).toBe("ACTIVE");
  });
  it("shows REMOVED on the closing visit and after", () => {
    expect(statusOnVisitNumber(removedOn3, 3)).toBe("REMOVED");
    expect(statusOnVisitNumber(removedOn3, 4)).toBe("REMOVED");
  });
  it("an active point is active; a closed point with no closing visit keeps its status", () => {
    expect(statusOnVisitNumber({ status: "ACTIVE", closedInVisit: null }, 1)).toBe("ACTIVE");
    expect(statusOnVisitNumber({ status: "STOPPED", closedInVisit: null }, 1)).toBe("STOPPED");
  });
});
