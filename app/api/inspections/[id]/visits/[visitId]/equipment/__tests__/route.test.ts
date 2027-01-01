/**
 * Gap sweep 17/12/2026, item 1 — placing and removing hire units.
 *
 * Tenancy is assertInspectionAssignedWrite's job (proven elsewhere); here it
 * is mocked, and the tests prove: a refusal is an opaque 404 that writes
 * nothing; every decision runs on the transaction client after the job row is
 * claimed (writeWithinInspectionScope); a lost scope writes nothing; and the
 * unit rules (open visit, no duplicate label on site, this job's unit only).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const m = vi.hoisted(() => ({
  getServerSession: vi.fn(),
  assertInspectionAssignedWrite: vi.fn(),
  scopeMatches: true,
  scopesSeen: [] as unknown[],
  inspectionFindUnique: vi.fn(),
  visitFindFirst: vi.fn(),
  unitFindFirst: vi.fn(),
  unitCreate: vi.fn(),
  unitUpdate: vi.fn(),
  rootUnitFindFirst: vi.fn(),
  rootUnitCreate: vi.fn(),
  rootUnitUpdate: vi.fn(),
}));

vi.mock("next-auth", () => ({ getServerSession: m.getServerSession }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/prisma", () => {
  const tx = {
    inspection: { findUnique: m.inspectionFindUnique },
    siteVisit: { findFirst: m.visitFindFirst },
    siteEquipmentUnit: { findFirst: m.unitFindFirst, create: m.unitCreate, update: m.unitUpdate },
  };
  return {
    prisma: {
      siteEquipmentUnit: { findFirst: m.rootUnitFindFirst, create: m.rootUnitCreate, update: m.rootUnitUpdate },
      __tx: tx,
    },
  };
});
vi.mock("@/lib/auth/assert-tenancy", async () => {
  const { prisma } = (await import("@/lib/prisma")) as unknown as { prisma: { __tx: unknown } };
  return {
    assertInspectionAssignedWrite: m.assertInspectionAssignedWrite,
    writeWithinInspectionScope: async (scope: unknown, _d: unknown, work: (tx: unknown) => Promise<unknown>) => {
      m.scopesSeen.push(scope);
      return m.scopeMatches ? work(prisma.__tx) : null;
    },
  };
});

import { POST } from "../route";
import { PATCH } from "../[unitId]/route";

const SCOPE = { id: "insp_1", technicianId: "tech_1" };
const ctx = { params: Promise.resolve({ id: "insp_1", visitId: "v2" }) };
const uctx = { params: Promise.resolve({ id: "insp_1", visitId: "v2", unitId: "unit_1" }) };
const req = (method: string, body: unknown) =>
  new NextRequest("http://localhost/api/inspections/insp_1/visits/v2/equipment", {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
const PLACE = { unitLabel: "AM-07", equipmentType: "AIR_MOVER_AXIAL" };

beforeEach(() => {
  vi.clearAllMocks();
  m.scopeMatches = true;
  m.scopesSeen = [];
  m.getServerSession.mockResolvedValue({ user: { id: "tech_1" } });
  m.assertInspectionAssignedWrite.mockResolvedValue({ ok: true, data: { inspectionManyWhere: SCOPE } });
  m.inspectionFindUnique.mockResolvedValue({ status: "IN_PROGRESS" });
  m.visitFindFirst.mockResolvedValue({ id: "v2", visitNumber: 2, submittedAt: null });
  m.unitFindFirst.mockResolvedValue(null);
  m.unitCreate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "unit_new", ...data }));
  m.unitUpdate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "unit_1", ...data }));
});

afterEach(() => {
  // No decision or write on the root client.
  expect(m.rootUnitFindFirst).not.toHaveBeenCalled();
  expect(m.rootUnitCreate).not.toHaveBeenCalled();
  expect(m.rootUnitUpdate).not.toHaveBeenCalled();
});

describe("POST place a unit", () => {
  it("places the unit against the open visit, under the helper's scope", async () => {
    const res = await POST(req("POST", PLACE), ctx);
    expect(res.status).toBe(201);
    expect(m.scopesSeen).toEqual([SCOPE]);
    // The "already on site" check looks at this job only: another business's
    // AM-07 neither blocks nor is revealed.
    expect(m.unitFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { inspectionId: "insp_1", unitLabel: "AM-07", removedAt: null } }),
    );
    expect(m.unitCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ inspectionId: "insp_1", placedVisitId: "v2", unitLabel: "AM-07", placedById: "tech_1" }),
      }),
    );
  });

  it("a job outside the caller's reach is a 404 and writes nothing", async () => {
    m.assertInspectionAssignedWrite.mockResolvedValue({ ok: false, status: 404, reason: "Inspection not found" });
    const res = await POST(req("POST", PLACE), ctx);
    expect(res.status).toBe(404);
    expect(m.unitCreate).not.toHaveBeenCalled();
  });

  it("a scope lost before the lock (another business, reassigned job) writes nothing", async () => {
    m.scopeMatches = false;
    const res = await POST(req("POST", PLACE), ctx);
    expect(res.status).toBe(404);
    expect(m.unitCreate).not.toHaveBeenCalled();
  });

  it("refuses a label already on site, a submitted visit, and a closed job", async () => {
    m.unitFindFirst.mockResolvedValueOnce({ id: "unit_1" });
    expect((await POST(req("POST", PLACE), ctx)).status).toBe(409);
    m.visitFindFirst.mockResolvedValueOnce({ id: "v2", visitNumber: 2, submittedAt: new Date() });
    expect((await POST(req("POST", PLACE), ctx)).status).toBe(409);
    m.inspectionFindUnique.mockResolvedValueOnce({ status: "COMPLETED" });
    const closed = await POST(req("POST", PLACE), ctx);
    expect(closed.status).toBe(409);
    expect(m.unitCreate).not.toHaveBeenCalled();
  });

  it("refuses an unknown type or extra field before any write", async () => {
    expect((await POST(req("POST", { ...PLACE, equipmentType: "TOASTER" }), ctx)).status).toBe(400);
    expect((await POST(req("POST", { ...PLACE, dailyRate: 1 }), ctx)).status).toBe(400);
    expect(m.scopesSeen).toEqual([]);
  });
});

describe("PATCH remove a unit", () => {
  it("removes this job's unit at the open visit", async () => {
    m.unitFindFirst.mockResolvedValue({ id: "unit_1", removedAt: null, placedAt: new Date("2026-12-14T22:00:00Z") });
    const res = await PATCH(req("PATCH", { removed: true }), uctx);
    expect(res.status).toBe(200);
    expect(m.unitFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "unit_1", inspectionId: "insp_1" } }));
    expect(m.unitUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ removedVisitId: "v2", removedById: "tech_1" }) }),
    );
  });

  it("another job's unit is not found and nothing changes", async () => {
    m.unitFindFirst.mockResolvedValue(null);
    expect((await PATCH(req("PATCH", { removed: true }), uctx)).status).toBe(404);
    expect(m.unitUpdate).not.toHaveBeenCalled();
  });

  it("a unit already removed is a conflict", async () => {
    m.unitFindFirst.mockResolvedValue({ id: "unit_1", removedAt: new Date(), placedAt: new Date() });
    expect((await PATCH(req("PATCH", { removed: true }), uctx)).status).toBe(409);
    expect(m.unitUpdate).not.toHaveBeenCalled();
  });

  it("anything but { removed: true } is refused", async () => {
    expect((await PATCH(req("PATCH", { removed: false }), uctx)).status).toBe(400);
    expect((await PATCH(req("PATCH", { removed: true, removedAt: "2026-01-01" }), uctx)).status).toBe(400);
  });
});
