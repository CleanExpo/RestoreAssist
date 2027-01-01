/**
 * Return-visit round (release-gate findings on PR 2872):
 *  - invalidating a reading (POST .../invalidate and the legacy DELETE) runs
 *    under the job lock a visit submission takes, so the two never interleave;
 *  - a reading on a permanent monitoring point keeps its role: PATCH cannot
 *    make it a reference (baseline) or take it out of monitoring.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const m = vi.hoisted(() => ({
  claim: vi.fn(),
  lockedWrites: [] as string[],
  rolledBack: false,
  findFirst: vi.fn(),
  updateMany: vi.fn(),
  txUpdateMany: vi.fn(),
  txFindReading: vi.fn(),
  newest: null as null | { location: string; surfaceType: string; moistureLevel: number; unit: string },
  reopen: vi.fn(),
  clearOutcome: vi.fn(),
  txAudit: vi.fn(),
}));
const SCOPE = { id: "insp_1", OR: [{ userId: "u1" }] };
const grant = {
  ok: true,
  data: { inspectionWhere: SCOPE, inspectionManyWhere: SCOPE, childInspectionFilter: { OR: [{ userId: "u1" }] } },
};

vi.mock("next-auth", () => ({ getServerSession: async () => ({ user: { id: "u1" } }) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/pulse/notify-client-change", () => ({ notifyClientDryingChange: vi.fn() }));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  resolveInspectionWrite: async () => grant,
  assertInspectionAssignedWrite: async () => grant,
  // The job lock: the real helper claims the job row first (the same claim
  // underJobLock makes for a visit submission), then runs the work.
  writeWithinInspectionScope: async (scope: unknown, data: unknown, work: (tx: unknown) => unknown) => {
    if (!(await m.claim(scope, data))) return null;
    // As Prisma does: only a throw undoes the claim on the job row.
    const run = async () => work({
      moisturePoint: { updateMany: m.reopen, findMany: async () => [] },
      siteVisit: { findFirst: async () => null },
      sketchRoom: { findMany: async () => [] },
      siteVisitPointOutcome: { updateMany: m.clearOutcome },
      moistureReading: {
        findFirst: async (q: unknown) => m.txFindReading(q),
        // What is left on the point once the invalidated reading is out.
        findMany: async () => {
          const { pointId } = (await m.txFindReading({})) ?? {};
          return m.newest ? [{ id: "left", pointId, recordedAt: new Date(), ...(m.newest as object) }] : [];
        },
        updateMany: async (a: unknown) => {
          m.lockedWrites.push("moistureReading.updateMany");
          return m.txUpdateMany(a);
        },
      },
      dryingGoalRecord: { findUnique: async () => null },
      auditLog: {
        create: async (a: unknown) => {
          m.lockedWrites.push("auditLog.create");
          return m.txAudit(a);
        },
      },
    });
    return run().catch((error: unknown) => {
      m.rolledBack = true;
      throw error;
    });
  },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    moistureReading: { findFirst: m.findFirst, updateMany: m.updateMany },
    auditLog: { create: vi.fn() },
  },
}));

import { POST as INVALIDATE } from "../invalidate/route";
import { DELETE, PATCH } from "../route";

const params = Promise.resolve({ id: "insp_1", readingId: "r1" });
const req = (method: string, body?: unknown) =>
  new NextRequest("http://localhost/api/inspections/insp_1/moisture/r1", {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

beforeEach(() => {
  vi.clearAllMocks();
  m.lockedWrites = [];
  m.rolledBack = false;
  m.newest = null;
  m.claim.mockResolvedValue(true);
  m.txFindReading.mockResolvedValue({ pointId: null });
  m.txUpdateMany.mockResolvedValue({ count: 1 });
  m.updateMany.mockResolvedValue({ count: 1 });
  m.findFirst.mockResolvedValue({ id: "r1", invalidatedAt: null, pointId: null, moistureLevel: 24 });
});

describe("invalidation takes the job lock", () => {
  it("POST invalidate: the claim on the job row comes first, then the write and its audit row", async () => {
    const res = await INVALIDATE(req("POST", { reason: "Meter not zeroed" }), { params });
    expect(res.status).toBe(200);
    expect(m.claim).toHaveBeenCalledWith(SCOPE, { updatedAt: expect.any(Date) });
    expect(m.lockedWrites).toEqual(["moistureReading.updateMany", "auditLog.create"]);
    expect(m.updateMany).not.toHaveBeenCalled(); // nothing written outside the lock
  });

  it("POST invalidate: a reading invalidated meanwhile answers 409 and writes no audit row", async () => {
    m.txUpdateMany.mockResolvedValue({ count: 0 });
    const res = await INVALIDATE(req("POST", { reason: "x" }), { params });
    expect(res.status).toBe(409);
    expect((await res.json()).error.message).toBe("This reading was just changed or invalidated. Reload and check it again.");
    // Matched on the value seen, so a correction in between is never invalidated.
    expect(m.txUpdateMany.mock.calls[0][0].where).toMatchObject({ invalidatedAt: null, moistureLevel: 24 });
    expect(m.txAudit).not.toHaveBeenCalled();
    expect(m.rolledBack).toBe(true); // the job's updatedAt too
  });

  it("POST invalidate: a replacement invalidated since the check is refused under the lock", async () => {
    m.findFirst.mockResolvedValue({ id: "r2", invalidatedAt: null });
    m.txFindReading.mockResolvedValue(null);
    const res = await INVALIDATE(req("POST", { reason: "x", replacementReadingId: "r2" }), { params });
    expect(res.status).toBe(422);
    expect((await res.json()).error.message).toBe("Replacement reading not found on this job");
    expect(m.lockedWrites).toEqual([]);
    expect(m.rolledBack).toBe(true);
  });

  it.each([
    ["DELETE", () => DELETE(req("DELETE"), { params })],
    ["PATCH role", () => PATCH(req("PATCH", { isBaseline: true }), { params })],
  ] as const)("%s that changes nothing: 404, and the job is left untouched", async (_name, call) => {
    m.txUpdateMany.mockResolvedValue({ count: 0 });
    const res = await call();
    expect(res.status).toBe(404);
    expect((await res.json()).error.message).toBe("Reading not found");
    expect(m.rolledBack).toBe(true);
  });

  it("legacy DELETE: also under the lock", async () => {
    const res = await DELETE(req("DELETE"), { params });
    expect(res.status).toBe(200);
    expect(m.claim).toHaveBeenCalledWith(SCOPE, { updatedAt: expect.any(Date) });
    expect(m.lockedWrites).toEqual(["moistureReading.updateMany", "auditLog.create"]);
  });

  it("lost write reach at write time: 404, nothing written", async () => {
    m.claim.mockResolvedValue(false);
    const res = await DELETE(req("DELETE"), { params });
    expect(res.status).toBe(404);
    expect(m.lockedWrites).toEqual([]);
  });
});

describe.each([
  ["POST", INVALIDATE],
  ["DELETE", DELETE],
] as const)("%s invalidation on a monitoring point", (method, invalidate) => {
  beforeEach(() => {
    m.txFindReading.mockResolvedValue({ pointId: "p1" });
  });

  it("reopens a STOPPED point and clears only its open visit dry stop", async () => {
    m.reopen.mockResolvedValue({ count: 1 });
    const res = await invalidate(req(method, { reason: "Meter fault" }), { params });
    expect(res.status).toBe(200);
    expect(m.txFindReading).toHaveBeenCalledWith({
      where: { id: "r1", inspectionId: "insp_1" },
      select: { pointId: true },
    });
    expect(m.reopen).toHaveBeenCalledWith({
      where: { id: "p1", inspectionId: "insp_1", status: "STOPPED" },
      data: { status: "ACTIVE", closedInVisitId: null },
    });
    expect(m.clearOutcome).toHaveBeenCalledWith({
      where: { pointId: "p1", outcome: "DRY_STOPPED", clearedAt: null, siteVisit: { submittedAt: null } },
      data: { clearedAt: m.txUpdateMany.mock.calls[0][0].data.invalidatedAt },
    });
    expect(m.txAudit).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: "Monitoring point reopened: its reading was invalidated",
        entityType: "MoisturePoint",
        entityId: "p1",
        inspectionId: "insp_1",
        userId: "u1",
      }),
    });
  });

  it("keeps the point stopped while its newest remaining reading is dry", async () => {
    m.newest = { location: "Hall", surfaceType: "plasterboard", moistureLevel: 1, unit: "PERCENT_MC" };
    const res = await invalidate(req(method, { reason: "Meter fault" }), { params });
    expect(res.status).toBe(200);
    expect(m.reopen).not.toHaveBeenCalled();
    expect(m.clearOutcome).not.toHaveBeenCalled();
  });

  it("reopens the point when its newest remaining reading is wet", async () => {
    m.newest = { location: "Hall", surfaceType: "plasterboard", moistureLevel: 24, unit: "PERCENT_MC" };
    m.reopen.mockResolvedValue({ count: 1 });
    const res = await invalidate(req(method, { reason: "Meter fault" }), { params });
    expect(res.status).toBe(200);
    expect(m.reopen).toHaveBeenCalledTimes(1);
  });

  it("leaves REMOVED and ACTIVE points and their outcomes untouched", async () => {
    m.reopen.mockResolvedValue({ count: 0 });
    const res = await invalidate(req(method, { reason: "Meter fault" }), { params });
    expect(res.status).toBe(200);
    expect(m.reopen.mock.calls[0][0].where.status).toBe("STOPPED");
    expect(m.clearOutcome).not.toHaveBeenCalled();
    expect(m.txAudit).toHaveBeenCalledTimes(1);
    expect(m.txAudit.mock.calls[0][0].data.entityType).toBe("MoistureReading");
  });
});

describe("PATCH flags on a permanent point's reading", () => {
  it("refuses baseline/monitoring changes with a plain 409", async () => {
    m.findFirst.mockResolvedValue({ pointId: "p1" });
    const res = await PATCH(req("PATCH", { isBaseline: true }), { params });
    expect(res.status).toBe(409);
    expect((await res.json()).error.message).toMatch(/monitoring point/);
    expect(m.txUpdateMany).not.toHaveBeenCalled();
    expect(m.updateMany).not.toHaveBeenCalled();
  });

  it("an older reading without a point can still change role, and the write re-checks pointId", async () => {
    const res = await PATCH(req("PATCH", { isMonitoringPoint: false }), { params });
    expect(res.status).toBe(200);
    expect(m.claim).toHaveBeenCalledWith(SCOPE, { updatedAt: expect.any(Date) });
    expect(m.updateMany).not.toHaveBeenCalled();
    expect(m.txUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ pointId: null }), data: { isMonitoringPoint: false } }),
    );
  });
});
