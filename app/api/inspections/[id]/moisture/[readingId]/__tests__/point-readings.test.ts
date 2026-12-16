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
  findFirst: vi.fn(),
  updateMany: vi.fn(),
  txUpdateMany: vi.fn(),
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
    return work({
      moistureReading: {
        updateMany: async (a: unknown) => {
          m.lockedWrites.push("moistureReading.updateMany");
          return m.txUpdateMany(a);
        },
      },
      auditLog: {
        create: async (a: unknown) => {
          m.lockedWrites.push("auditLog.create");
          return m.txAudit(a);
        },
      },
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
  m.claim.mockResolvedValue(true);
  m.txUpdateMany.mockResolvedValue({ count: 1 });
  m.updateMany.mockResolvedValue({ count: 1 });
  m.findFirst.mockResolvedValue({ id: "r1", invalidatedAt: null, pointId: null });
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
    expect(m.txAudit).not.toHaveBeenCalled();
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
