import { beforeEach, describe, expect, it, vi } from "vitest";

// RA-8494: the caller here may see money; the money rule is proven in
// technician-no-money.test.ts (see lib/auth/__mocks__/redact-money.ts).
vi.mock("@/lib/auth/redact-money");
import { NextRequest } from "next/server";

const getServerSession = vi.hoisted(() => vi.fn());
const verifyAdminFromDb = vi.hoisted(() => vi.fn());
const assertInspectionTenancy = vi.hoisted(() => vi.fn());
const applyRateLimit = vi.hoisted(() => vi.fn());
const scopeVariationFindFirst = vi.hoisted(() => vi.fn());
const scopeVariationUpdate = vi.hoisted(() => vi.fn());

vi.mock("next-auth", () => ({ getServerSession }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/admin-auth", () => ({ verifyAdminFromDb }));
vi.mock("@/lib/auth/assert-tenancy", () => ({ assertInspectionTenancy }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit }));
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: async (
    request: NextRequest,
    _userId: string,
    fn: (rawBody: string) => Promise<Response>,
  ) => fn(await request.text()),
}));
const auditCreate = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => {
  const prisma = {
    inspection: { findUnique: vi.fn() },
    auditLog: { create: auditCreate },
    scopeVariation: {
      findMany: vi.fn(),
      create: vi.fn(),
      findFirst: scopeVariationFindFirst,
      findUnique: async () => ({ id: "var-1", status: "APPROVED" }),
      updateMany: scopeVariationUpdate,
    },
    $transaction: (work: (tx: unknown) => unknown) => work(prisma),
  };
  return { prisma };
});

import { PATCH } from "../route";

function patchRequest() {
  return new NextRequest(
    "http://localhost/api/inspections/insp-B/scope-variations",
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        variationId: "var-1",
        status: "APPROVED",
        notes: "approved",
      }),
    },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  getServerSession.mockResolvedValue({ user: { id: "admin-A" } });
  verifyAdminFromDb.mockResolvedValue({
    response: null,
    user: { id: "admin-A", role: "ADMIN", organizationId: "org-A" },
  });
  applyRateLimit.mockResolvedValue(null);
  // The variation exists and is actionable on purpose. If it were null the
  // handler's own "Variation not found" branch would also return 404 — the
  // same status as the tenancy refusal — and the control below would pass
  // against the unfixed route. This mock is what lets the mutant reach the
  // approval write and go red.
  scopeVariationFindFirst.mockResolvedValue({ id: "var-1", status: "PENDING", approvedByUserId: "manager-A" });
  scopeVariationUpdate.mockResolvedValue({ count: 1 });
  assertInspectionTenancy.mockResolvedValue({
    ok: true,
    data: { userId: "admin-A", inspectionId: "insp-B" },
  });
});

describe("PATCH /api/inspections/[id]/scope-variations", () => {
  it("refuses an admin outside the inspection's tenancy", async () => {
    assertInspectionTenancy.mockResolvedValue({
      ok: false,
      status: 404,
      reason: "Inspection not found",
    });

    const response = await PATCH(patchRequest(), {
      params: Promise.resolve({ id: "insp-B" }),
    });

    expect(response.status).toBe(404);
    // A gate that returned the right status while still touching the other
    // tenant's rows would pass a status-only assertion.
    expect(scopeVariationFindFirst).not.toHaveBeenCalled();
    expect(scopeVariationUpdate).not.toHaveBeenCalled();
  });

  it("approves a pending variation inside the caller's tenancy", async () => {
    const response = await PATCH(patchRequest(), {
      params: Promise.resolve({ id: "insp-B" }),
    });

    expect(response.status).toBe(200);
    expect(scopeVariationUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "var-1", inspectionId: "insp-B", status: "PENDING" },
        data: expect.objectContaining({
          status: "APPROVED",
          approvedByUserId: "admin-A",
        }),
      }),
    );
    expect(auditCreate.mock.calls[0][0].data).toMatchObject({
      inspectionId: "insp-B", userId: "admin-A", previousValue: "PENDING", newValue: "APPROVED",
      changes: JSON.stringify({ recordedBy: "manager-A" }),
    });
  });

  it("keeps the answer that came first when two admins answer at once", async () => {
    scopeVariationUpdate.mockResolvedValue({ count: 0 });
    const response = await PATCH(patchRequest(), { params: Promise.resolve({ id: "insp-B" }) });
    expect(response.status).toBe(409);
    expect(auditCreate).not.toHaveBeenCalled();
  });
});
