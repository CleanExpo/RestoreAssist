import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// RA-6949 — the per-job Pulse toggle rides the existing inspection PATCH idiom.
const getServerSession = vi.fn();
const resolveInspectionWrite = vi.fn();
const inspectionFindUnique = vi.fn();
const inspectionUpdate = vi.fn();
const inspectionUpdateMany = vi.fn();

vi.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => getServerSession(...args),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertInspectionTenancy: vi.fn(),
  resolveInspectionWrite: (...args: unknown[]) =>
    resolveInspectionWrite(...args),
}));
vi.mock("@/lib/organization-credits", () => ({
  getResourceTenant: async () => ({ organizationId: "org_1" }),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    organization: { findUnique: async () => ({ country: "NZ" }) },
    inspection: {
      findUnique: (...args: unknown[]) => inspectionFindUnique(...args),
      update: (...args: unknown[]) => inspectionUpdate(...args),
      updateMany: (...args: unknown[]) => inspectionUpdateMany(...args),
    },
  },
}));

import { PATCH } from "../route";

function patch(body: Record<string, unknown>) {
  return new NextRequest("http://localhost/api/inspections/insp_1", {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

const ctx = { params: Promise.resolve({ id: "insp_1" }) };

beforeEach(() => {
  vi.clearAllMocks();
  getServerSession.mockResolvedValue({ user: { id: "user_1" } });
  resolveInspectionWrite.mockResolvedValue({
    ok: true,
    data: { inspectionWhere: { id: "insp_1" } },
  });
  inspectionUpdate.mockResolvedValue({ id: "insp_1" });
});

describe("PATCH /api/inspections/[id] — pulseEnabled toggle", () => {
  it("enables Pulse for the job", async () => {
    const res = await PATCH(patch({ pulseEnabled: true }), ctx);
    expect(res.status).toBe(200);
    expect(inspectionUpdate).toHaveBeenCalledWith({
      where: { id: "insp_1" },
      data: { pulseEnabled: true },
    });
  });

  it("disables Pulse for the job (mid-dispute kill switch)", async () => {
    const res = await PATCH(patch({ pulseEnabled: false }), ctx);
    expect(res.status).toBe(200);
    expect(inspectionUpdate).toHaveBeenCalledWith({
      where: { id: "insp_1" },
      data: { pulseEnabled: false },
    });
  });

  it("ignores a non-boolean pulseEnabled and updates nothing", async () => {
    const res = await PATCH(patch({ pulseEnabled: "yes" }), ctx);
    expect(res.status).toBe(400);
    expect(inspectionUpdate).not.toHaveBeenCalled();
  });

  it("rejects an unauthenticated caller", async () => {
    getServerSession.mockResolvedValue(null);
    const res = await PATCH(patch({ pulseEnabled: true }), ctx);
    expect(res.status).toBe(401);
    expect(inspectionUpdate).not.toHaveBeenCalled();
  });
});

describe("PATCH /api/inspections/[id] smsUpdatesEnabled toggle", () => {
  beforeEach(() => {
    getServerSession.mockResolvedValue({ user: { id: "user_1", role: "USER" } });
    inspectionFindUnique.mockResolvedValue({ userId: "user_1", client: { phone: "021 234 5678" } });
    inspectionUpdateMany.mockResolvedValue({ count: 1 });
  });

  it("requires the client ID to enable texts", async () => {
    expect((await PATCH(patch({ smsUpdatesEnabled: true }), ctx)).status).toBe(400);
    expect(inspectionUpdateMany).not.toHaveBeenCalled();
    expect(inspectionUpdate).not.toHaveBeenCalled();
  });

  it.each([undefined, "021 999 9999", ""])("rejects missing or stale consent (%s)", async (smsMobile) => {
    const res = await PATCH(patch({ smsUpdatesEnabled: true, smsClientId: "client_1", smsMobile }), ctx);
    expect(res.status).toBe(409);
    expect((await res.json()).error.message).toBe("The client's mobile changed. Refresh the page and check the number before turning texts on.");
    expect(inspectionUpdateMany).not.toHaveBeenCalled();
    expect(inspectionUpdate).not.toHaveBeenCalled();
  });

  it("refuses texts to a landline", async () => {
    const phone = "09 123 4567";
    inspectionFindUnique.mockResolvedValue({ userId: "user_1", client: { phone } });
    const res = await PATCH(patch({ smsUpdatesEnabled: true, smsClientId: "client_1", smsMobile: phone }), ctx);
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toBe("This client has no mobile number to text.");
    expect(inspectionUpdateMany).not.toHaveBeenCalled();
  });

  it("says the client has no mobile, not that it changed, when there is none", async () => {
    inspectionFindUnique.mockResolvedValue({ userId: "user_1", client: { phone: null } });
    const res = await PATCH(patch({ smsUpdatesEnabled: true, smsClientId: "client_1" }), ctx);
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toBe("This client has no mobile number to text.");
  });

  it("rejects a stale client without a second write", async () => {
    inspectionUpdateMany.mockResolvedValue({ count: 0 });
    const res = await PATCH(patch({ smsUpdatesEnabled: true, smsClientId: "old", smsMobile: "021 234 5678" }), ctx);
    expect(res.status).toBe(409);
    expect((await res.json()).error.message).toBe("The client on this job changed. Refresh the page and check before turning texts on.");
    expect(inspectionUpdate).not.toHaveBeenCalled();
  });

  it("turns texts off without a client ID", async () => {
    expect((await PATCH(patch({ smsUpdatesEnabled: false }), ctx)).status).toBe(200);
    expect(inspectionUpdate).toHaveBeenCalledWith({ where: { id: "insp_1" }, data: { smsUpdatesEnabled: false, smsConsentMobile: null } });
  });

  it.each([
    ["USER", "user_1"],
    ["MANAGER", "owner_1"],
  ])("allows a %s with owner actions", async (role, userId) => {
    getServerSession.mockResolvedValue({ user: { id: "user_1", role } });
    inspectionFindUnique.mockResolvedValue({ userId, client: { phone: "021 234 5678" } });
    const res = await PATCH(patch({ smsUpdatesEnabled: true, smsClientId: "client_1", smsMobile: "+64212345678" }), ctx);
    expect(res.status).toBe(200);
    expect(inspectionUpdateMany).toHaveBeenCalledWith({
      where: { id: "insp_1", clientId: "client_1", client: { phone: "021 234 5678" } },
      data: { smsUpdatesEnabled: true, smsConsentMobile: "+64212345678" },
    });
  });

  it("refuses the whole edit when a non-owner tries to disable texts", async () => {
    getServerSession.mockResolvedValue({ user: { id: "user_1", role: "USER" } });
    inspectionFindUnique.mockResolvedValue({ userId: "owner_1" });
    const res = await PATCH(patch({ smsUpdatesEnabled: false, technicianName: "Sam" }), ctx);
    expect(res.status).toBe(403);
    expect((await res.json()).error.message).toBe("Only the job owner, or a manager who can edit this job, can change texts for it.");
    expect(inspectionUpdate).not.toHaveBeenCalled();
  });
});
