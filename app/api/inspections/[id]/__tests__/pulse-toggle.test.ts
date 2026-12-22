import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// RA-6949 — the per-job Pulse toggle rides the existing inspection PATCH idiom.
const getServerSession = vi.fn();
const resolveInspectionWrite = vi.fn();
const inspectionFindUnique = vi.fn();
const inspectionUpdate = vi.fn();
const inspectionUpdateMany = vi.fn();
const clientFindFirst = vi.fn();
const roleInDb = vi.fn();
const bills = vi.fn();
const twilio = vi.fn();
/** The job as the texting rule reads it. */
const jobRow = vi.fn();

vi.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => getServerSession(...args),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertInspectionTenancy: vi.fn(),
  resolveInspectionWrite: (...args: unknown[]) =>
    resolveInspectionWrite(...args),
  resolveClientReach: async () => ({ ok: true, data: { userId: "reach" } }),
}));
vi.mock("@/lib/organization-credits", () => ({
  getResourceTenant: async () => ({ organizationId: "org_1" }),
  resourceBillsToCaller: (...args: unknown[]) => bills(...args),
}));
vi.mock("@/lib/sms/twilio-client", () => ({ resolveJobTwilio: (...args: unknown[]) => twilio(...args) }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: async () => ({ role: roleInDb() }) },
    client: { findFirst: (...args: unknown[]) => clientFindFirst(...args) },
    organization: { findUnique: async () => ({ name: "Auckland Dry", country: "NZ" }) },
    inspection: {
      findUnique: (...args: unknown[]) => inspectionFindUnique(...args),
      findFirst: (...args: unknown[]) => jobRow(...args),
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
    data: { inspectionWhere: { id: "insp_1" }, inspectionManyWhere: { id: "insp_1" } },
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
  const job = (over: Record<string, unknown> = {}, client: Record<string, unknown> = {}) => ({
    userId: "user_1",
    createdAt: new Date("2026-12-01T00:00:00Z"),
    inspectionNumber: "NIR-2026-12-AB12CD",
    isSample: false,
    smsUpdatesEnabled: false,
    smsConsentMobile: null,
    report: null,
    client: {
      id: "client_1",
      phone: "021 234 5678",
      email: "client@aucklandhomes.co.nz",
      isSample: false,
      pulseOptOut: false,
      userId: "user_1",
      createdAt: new Date("2026-11-01T00:00:00Z"),
      ...client,
    },
    ...over,
  });
  const turnOn = (body: Record<string, unknown> = {}) =>
    PATCH(patch({ smsUpdatesEnabled: true, smsClientId: "client_1", smsMobile: "021 234 5678", ...body }), ctx);

  beforeEach(() => {
    bills.mockResolvedValue(true);
    twilio.mockResolvedValue({ ok: true, twilio: {} });
    jobRow.mockResolvedValue(job());
    getServerSession.mockResolvedValue({ user: { id: "user_1", role: "USER" } });
    roleInDb.mockReturnValue("USER");
    inspectionFindUnique.mockResolvedValue({ userId: "user_1" });
    clientFindFirst.mockResolvedValue({ phone: "021 234 5678", pulseOptOut: false });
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
    clientFindFirst.mockResolvedValue({ phone, pulseOptOut: false });
    jobRow.mockResolvedValue(job({}, { phone }));
    const res = await PATCH(patch({ smsUpdatesEnabled: true, smsClientId: "client_1", smsMobile: phone }), ctx);
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toBe("There's no mobile number for the client on this job.");
    expect(inspectionUpdateMany).not.toHaveBeenCalled();
  });

  it("says the client has no mobile, not that it changed, when there is none", async () => {
    clientFindFirst.mockResolvedValue({ phone: null, pulseOptOut: false });
    jobRow.mockResolvedValue(job({}, { phone: null }));
    const res = await PATCH(patch({ smsUpdatesEnabled: true, smsClientId: "client_1" }), ctx);
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toBe("There's no mobile number for the client on this job.");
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
    roleInDb.mockReturnValue(role);
    inspectionFindUnique.mockResolvedValue({ userId });
    const res = await PATCH(patch({ smsUpdatesEnabled: true, smsClientId: "client_1", smsMobile: "+64212345678" }), ctx);
    expect(res.status).toBe(200);
    expect(inspectionUpdateMany).toHaveBeenCalledWith({
      where: { id: "insp_1", clientId: "client_1", client: { phone: "021 234 5678", pulseOptOut: false } },
      data: { smsUpdatesEnabled: true, smsConsentMobile: "+64212345678" },
    });
  });

  it("reads the client through the caller's own client reach", async () => {
    clientFindFirst.mockResolvedValue(null);
    const res = await PATCH(patch({ smsUpdatesEnabled: true, smsClientId: "client_1", smsMobile: "021 234 5678" }), ctx);
    expect(res.status).toBe(404);
    expect(clientFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { AND: [{ id: "client_1" }, { userId: "reach" }] } }),
    );
    expect(inspectionUpdateMany).not.toHaveBeenCalled();
  });

  it("does not turn texts on for a client who opted out", async () => {
    clientFindFirst.mockResolvedValue({ phone: "021 234 5678", pulseOptOut: true });
    jobRow.mockResolvedValue(job({}, { pulseOptOut: true }));
    const res = await PATCH(patch({ smsUpdatesEnabled: true, smsClientId: "client_1", smsMobile: "021 234 5678" }), ctx);
    expect(res.status).toBe(409);
    expect(inspectionUpdateMany).not.toHaveBeenCalled();
  });

  // The switch and the sender share one rule, so it can never be turned on for a
  // job the sender would refuse: here, a technician's job from before they joined.
  it("cannot turn texts on for a job that belongs to another business", async () => {
    bills.mockResolvedValue(false);
    const res = await turnOn();
    expect(res.status).toBe(409);
    expect((await res.json()).error.message).toMatch(/belongs to another business/);
    expect(inspectionUpdateMany).not.toHaveBeenCalled();
  });

  it.each<[string, () => void]>([
    ["demoted", () => roleInDb.mockReturnValue("USER")],
    ["no longer able to edit the job", () => resolveInspectionWrite.mockResolvedValue({ ok: false, status: 404, reason: "Inspection not found" })],
  ])("a manager %s while the account is being checked cannot turn texts on", async (_what, lose) => {
    roleInDb.mockReturnValue("MANAGER");
    inspectionFindUnique.mockResolvedValue({ userId: "owner_1" });
    bills.mockImplementationOnce(async () => { lose(); return true; });
    const res = await turnOn();
    expect(res.status).toBe(403);
    expect(inspectionUpdateMany).not.toHaveBeenCalled();
  });

  it("cannot turn texts on for a demo job", async () => {
    jobRow.mockResolvedValue(job({ isSample: true }));
    const res = await turnOn();
    expect(res.status).toBe(409);
    expect((await res.json()).error.message).toMatch(/demo job/);
    expect(inspectionUpdateMany).not.toHaveBeenCalled();
  });

  it("cannot turn texts on while Twilio is not connected", async () => {
    twilio.mockResolvedValue({ ok: false, reason: "NOT_CONNECTED", message: "x" });
    const res = await turnOn();
    expect(res.status).toBe(409);
    expect((await res.json()).error.message).toMatch(/Connect your Twilio account/);
    expect(inspectionUpdateMany).not.toHaveBeenCalled();
  });

  it("a demoted manager whose session still says MANAGER is refused", async () => {
    getServerSession.mockResolvedValue({ user: { id: "user_1", role: "MANAGER" } });
    inspectionFindUnique.mockResolvedValue({ userId: "owner_1" });
    expect((await PATCH(patch({ smsUpdatesEnabled: false }), ctx)).status).toBe(403);
    expect(inspectionUpdate).not.toHaveBeenCalled();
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
