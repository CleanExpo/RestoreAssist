/**
 * SP-J — POST /api/inspections/[id]/handover tests.
 *
 * Auth + tenancy + status-gate + idempotency + happy-path coverage. Mirrors
 * the close-route test shape so a future review can diff them side-by-side.
 *
 * Spec ref: docs/superpowers/specs/2026-05-14-signin-jobclose-audit-design.md §9.
 * Punchlist ref: docs/discovery/2026-05-15-punchlist.md VERIFIED P0 #1.
 */
import { describe, expect, it, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
const assertInspectionTenancy = vi.fn();
// RA-8734: the GET re-sign opens the job with the organisation read reach.
const assertInspectionReadable = vi.fn();
const resolveInspectionWrite = vi.fn();
const exportHandoverPackageToBYOKStorage = vi.fn();
const writeLifecycleTransition = vi.fn();
const inspectionFindUnique = vi.fn();
const inspectionUpdateMany = vi.fn();
const userFindUnique = vi.fn();
const createSignedUrl = vi.fn();
const replayScopes = vi.hoisted(() => [] as string[]);

vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => getServerSession(...a),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertInspectionTenancy: (...a: unknown[]) => assertInspectionTenancy(...a),
  assertInspectionReadable: (...a: unknown[]) => assertInspectionReadable(...a),
  resolveInspectionWrite: (...a: unknown[]) => resolveInspectionWrite(...a),
}));
vi.mock("@/lib/queue/exportHandoverPackageToBYOKStorage", () => ({
  exportHandoverPackageToBYOKStorage: (...a: unknown[]) =>
    exportHandoverPackageToBYOKStorage(...a),
}));
vi.mock("@/lib/audit/lifecycle-event", () => ({
  writeLifecycleTransition: (...a: unknown[]) =>
    writeLifecycleTransition(...a),
}));
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: async (
    _req: unknown,
    scope: string,
    handler: (body: string) => Promise<Response>,
  ) => {
    replayScopes.push(scope);
    const req = _req as { text: () => Promise<string> };
    const body = await req.text();
    return handler(body);
  },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    inspection: {
      findUnique: (...a: unknown[]) => inspectionFindUnique(...a),
      updateMany: (...a: unknown[]) => inspectionUpdateMany(...a),
    },
    user: {
      findUnique: (...a: unknown[]) => userFindUnique(...a),
    },
  },
}));
vi.mock("@/lib/supabase-server", () => ({
  getSupabaseServerClient: () => ({
    storage: {
      from: () => ({
        createSignedUrl: (...a: unknown[]) => createSignedUrl(...a),
      }),
    },
  }),
}));

import { POST, GET } from "../route";

beforeEach(() => {
  getServerSession.mockReset();
  assertInspectionTenancy.mockReset();
  assertInspectionReadable.mockReset();
  resolveInspectionWrite.mockReset();
  exportHandoverPackageToBYOKStorage.mockReset();
  writeLifecycleTransition.mockReset();
  inspectionFindUnique.mockReset();
  inspectionUpdateMany.mockReset();
  createSignedUrl.mockReset();
  userFindUnique.mockReset();
  replayScopes.length = 0;

  // RA-8067: the lifecycle actor role is read from the database row.
  userFindUnique.mockResolvedValue({ role: "USER", isJuniorTechnician: false });

  // Default happy-path doubles. Each `it()` overrides as needed.
  inspectionFindUnique.mockResolvedValue({
    status: "CLOSED",
    handoverCompletedAt: null,
  });
  inspectionUpdateMany.mockResolvedValue({ count: 1 });
  resolveInspectionWrite.mockResolvedValue({
    ok: true,
    data: {
      inspectionWhere: { id: "ins_1" },
      inspectionManyWhere: { id: "ins_1" },
      childInspectionFilter: undefined,
    },
  });
  exportHandoverPackageToBYOKStorage.mockResolvedValue({
    storageKey: "handovers/org_1/ins_1/handover-package.zip",
    byteSize: 456,
    mirrorJobId: "mj_h_1",
  });
  writeLifecycleTransition.mockResolvedValue({
    id: "trans_h_1",
    auditLogId: "audit_h_1",
  });
  createSignedUrl.mockResolvedValue({
    data: { signedUrl: "https://signed.example/handover.zip" },
    error: null,
  });
});

function makeReq(): NextRequest {
  return new NextRequest("http://localhost/api/inspections/ins_1/handover", {
    method: "POST",
    body: JSON.stringify({}),
    headers: { "content-type": "application/json" },
  });
}

const routeParams = { params: Promise.resolve({ id: "ins_1" }) };

describe("POST /api/inspections/[id]/handover — auth + tenancy", () => {
  it("RA-8067: stamps the database role, not a stale session role, on the transition", async () => {
    // The login cookie still says MANAGER; the owner has since demoted the
    // user to USER. The append-only record must carry the current role in
    // the progress vocabulary.
    getServerSession.mockResolvedValueOnce({
      user: { id: "u_1", name: "Alice Tradie", role: "MANAGER" },
    });
    userFindUnique.mockResolvedValueOnce({
      role: "USER",
      isJuniorTechnician: false,
    });

    const res = await POST(makeReq(), routeParams);

    expect(res.status).toBe(200);
    expect(userFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "u_1" } }),
    );
    expect(writeLifecycleTransition).toHaveBeenCalledTimes(1);
    expect(writeLifecycleTransition.mock.calls[0][0].actorRole).toBe(
      "TECHNICIAN",
    );
  });

  it("RA-8067: 403 and no package when the caller's user row is gone", async () => {
    getServerSession.mockResolvedValueOnce({
      user: { id: "u_1", name: "A", role: "MANAGER" },
    });
    // A gone row answers every read the same way.
    userFindUnique.mockResolvedValue(null);

    const res = await POST(makeReq(), routeParams);

    expect(res.status).toBe(403);
    expect(exportHandoverPackageToBYOKStorage).not.toHaveBeenCalled();
    expect(inspectionUpdateMany).not.toHaveBeenCalled();
    expect(writeLifecycleTransition).not.toHaveBeenCalled();
  });

  it("401 when no session", async () => {
    getServerSession.mockResolvedValueOnce(null);
    const res = await POST(makeReq(), routeParams);
    expect(res.status).toBe(401);
  });

  it("404 when tenancy fails (different org)", async () => {
    getServerSession.mockResolvedValueOnce({ user: { id: "u_1" } });
    resolveInspectionWrite.mockResolvedValueOnce({
      ok: false,
      status: 404,
      reason: "Inspection not found",
    });
    const res = await POST(makeReq(), routeParams);
    expect(res.status).toBe(404);
  });
});

describe("POST /api/inspections/[id]/handover — status gate", () => {
  it("409 when inspection is not CLOSED (e.g. IN_BILLING)", async () => {
    getServerSession.mockResolvedValueOnce({
      user: { id: "u_1", name: "A", role: "USER" },
    });
    assertInspectionTenancy.mockResolvedValueOnce({
      ok: true,
      data: { id: "ins_1", userId: "u_1", workspaceId: "ws_1" },
    });
    inspectionFindUnique.mockResolvedValueOnce({
      status: "IN_BILLING",
      handoverCompletedAt: null,
    });
    const res = await POST(makeReq(), routeParams);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error.code).toBe("CONFLICT");
    expect(body.error.missing).toContain("invalid_transition");
  });

  it("409 when already handed over (idempotency)", async () => {
    getServerSession.mockResolvedValueOnce({
      user: { id: "u_1", name: "A", role: "USER" },
    });
    assertInspectionTenancy.mockResolvedValueOnce({
      ok: true,
      data: { id: "ins_1", userId: "u_1", workspaceId: "ws_1" },
    });
    inspectionFindUnique.mockResolvedValueOnce({
      status: "CLOSED",
      handoverCompletedAt: new Date("2026-05-15T01:00:00Z"),
    });
    const res = await POST(makeReq(), routeParams);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error.code).toBe("CONFLICT");
    expect(body.error.missing).toContain("handover_already_done");
  });
});

describe("POST /api/inspections/[id]/handover — happy path", () => {
  it("200 + writes storage key + handoverCompletedAt + transition", async () => {
    getServerSession.mockResolvedValueOnce({
      user: { id: "u_1", name: "Alice Tradie", role: "USER" },
    });
    assertInspectionTenancy.mockResolvedValueOnce({
      ok: true,
      data: { id: "ins_1", userId: "u_1", workspaceId: "ws_1" },
    });

    const res = await POST(makeReq(), routeParams);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.storageKey).toBe(
      "handovers/org_1/ins_1/handover-package.zip",
    );
    expect(body.data.packageUrl).toBe(
      "https://signed.example/handover.zip",
    );

    // CAS guard — only stamps the timestamp + key when the row is still
    // CLOSED + handover not already recorded. A duplicate POST that races
    // would miss the CAS predicate and return 0 → 409.
    expect(inspectionUpdateMany).toHaveBeenCalledTimes(1);
    const casCall = inspectionUpdateMany.mock.calls[0][0];
    expect(casCall.where.status).toBe("CLOSED");
    expect(casCall.where.handoverCompletedAt).toBeNull();
    expect(casCall.data.handoverPackageStorageKey).toBe(
      "handovers/org_1/ins_1/handover-package.zip",
    );
    expect(casCall.data.handoverCompletedAt).toBeInstanceOf(Date);

    // Audit transition written with the SP-J transition key.
    expect(writeLifecycleTransition).toHaveBeenCalledTimes(1);
    const txArgs = writeLifecycleTransition.mock.calls[0][0];
    expect(txArgs.transitionKey).toBe("complete_handover");
    expect(txArgs.auditAction).toBe("JOB_HANDED_OVER");

    expect(exportHandoverPackageToBYOKStorage).toHaveBeenCalledWith("ins_1");
  });

  it("409 status_drift when CAS finds row already handed over (race)", async () => {
    getServerSession.mockResolvedValueOnce({
      user: { id: "u_1", name: "A", role: "USER" },
    });
    assertInspectionTenancy.mockResolvedValueOnce({
      ok: true,
      data: { id: "ins_1", userId: "u_1", workspaceId: "ws_1" },
    });
    inspectionUpdateMany.mockResolvedValueOnce({ count: 0 });
    const res = await POST(makeReq(), routeParams);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error.missing).toContain("status_drift");
  });

  it("500 when storage export throws (hard failure — not fire-and-forget)", async () => {
    getServerSession.mockResolvedValueOnce({
      user: { id: "u_1", name: "A", role: "USER" },
    });
    assertInspectionTenancy.mockResolvedValueOnce({
      ok: true,
      data: { id: "ins_1", userId: "u_1", workspaceId: "ws_1" },
    });
    exportHandoverPackageToBYOKStorage.mockRejectedValueOnce(
      new Error("supabase down"),
    );

    const res = await POST(makeReq(), routeParams);
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error.code).toBe("INTERNAL");
  });
});

describe("GET /api/inspections/[id]/handover — re-sign download", () => {
  function makeGetReq(): NextRequest {
    return new NextRequest("http://localhost/api/inspections/ins_1/handover", {
      method: "GET",
    });
  }

  it("404 when handover not complete", async () => {
    getServerSession.mockResolvedValueOnce({
      user: { id: "u_1", name: "A", role: "USER" },
    });
    assertInspectionReadable.mockResolvedValueOnce({
      ok: true,
      data: { id: "ins_1", userId: "u_1", workspaceId: "ws_1" },
    });
    inspectionFindUnique.mockResolvedValueOnce({
      handoverCompletedAt: null,
      handoverPackageStorageKey: null,
    });

    const res = await GET(makeGetReq(), routeParams);
    expect(res.status).toBe(404);
  });

  it("200 + signed URL when package exists", async () => {
    getServerSession.mockResolvedValueOnce({
      user: { id: "u_1", name: "A", role: "USER" },
    });
    assertInspectionReadable.mockResolvedValueOnce({
      ok: true,
      data: { id: "ins_1", userId: "u_1", workspaceId: "ws_1" },
    });
    inspectionFindUnique.mockResolvedValueOnce({
      handoverCompletedAt: new Date("2026-05-15T01:00:00Z"),
      handoverPackageStorageKey: "handovers/org_1/ins_1/handover-package.zip",
    });

    const res = await GET(makeGetReq(), routeParams);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.packageUrl).toBe("https://signed.example/handover.zip");
    expect(body.data.storageKey).toBe(
      "handovers/org_1/ins_1/handover-package.zip",
    );
  });
});

describe("RA-8066: the handover package is not given to a technician", () => {
  // One row answers both questions the route asks of the database.
  const technician = {
    role: "USER",
    isJuniorTechnician: false,
    organizationId: "org_1",
    organization: { ownerId: "owner_1" },
  };

  beforeEach(() => {
    getServerSession.mockResolvedValue({
      user: { id: "tech_1", name: "Tess Technician", role: "USER" },
    });
    userFindUnique.mockResolvedValue(technician);
  });

  it("completes the handover with no storage key and no link", async () => {
    const res = await POST(makeReq(), routeParams);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.moneyWithheld).toBe(true);
    expect(body.data).toMatchObject({ storageKey: null, packageUrl: null });
    expect(body.data.handoverCompletedAt).toEqual(expect.any(String));
    expect(inspectionUpdateMany).toHaveBeenCalledTimes(1);
    expect(createSignedUrl).not.toHaveBeenCalled();
    expect(JSON.stringify(body)).not.toContain("handover-package");
  });

  it("refuses a technician who asks for a finished handover", async () => {
    assertInspectionReadable.mockResolvedValue({ ok: true, data: {} });
    inspectionFindUnique.mockResolvedValue({
      handoverCompletedAt: new Date("2026-12-05T00:00:00Z"),
      handoverPackageStorageKey: "handovers/org_1/ins_1/handover-package.zip",
    });

    const res = await GET(
      new NextRequest("http://localhost/api/inspections/ins_1/handover"),
      routeParams,
    );

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error.message).toContain("only an owner or manager");
    expect(JSON.stringify(body)).not.toContain("handover-package");
    expect(createSignedUrl).not.toHaveBeenCalled();
  });

  it("keeps a stored reply apart once the caller may no longer see money", async () => {
    await POST(makeReq(), routeParams);
    userFindUnique.mockResolvedValue({ ...technician, role: "MANAGER" });
    await POST(makeReq(), routeParams);

    expect(replayScopes).toEqual(["tech_1:no-money", "tech_1"]);
  });

  it("gives no link when the caller loses money sight during the handover", async () => {
    userFindUnique.mockResolvedValueOnce({ ...technician, role: "MANAGER" });

    const res = await POST(makeReq(), routeParams);

    expect(res.status).toBe(200);
    expect((await res.json()).data.packageUrl).toBeNull();
    expect(createSignedUrl).not.toHaveBeenCalled();
  });
});
