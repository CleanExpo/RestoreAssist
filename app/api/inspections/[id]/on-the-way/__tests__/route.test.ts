import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const m = vi.hoisted(() => ({ session: vi.fn(), tenancy: vi.fn(), job: vi.fn(), send: vi.fn(), rate: vi.fn(), readable: vi.fn(), role: vi.fn() }));
vi.mock("next-auth", () => ({ getServerSession: m.session }));
vi.mock("@/lib/prisma", () => ({ prisma: { inspection: { findUnique: m.job }, user: { findUnique: async () => ({ role: m.role() }) } } }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/assert-tenancy", () => ({ assertInspectionAssignedWrite: m.tenancy, assertInspectionReadable: m.readable }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: m.rate }));
vi.mock("@/lib/sms/client-texts", async (orig) => ({
  ...(await orig<typeof import("@/lib/sms/client-texts")>()),
  sendClientText: m.send,
}));

import { POST } from "../route";

const ASSIGNED = { id: "insp_1", technicianId: "tech_1" };
const REACH = { id: "insp_1", OR: [{ userId: "owner_1" }] };
const NOT_ALLOWED =
  "Only the technician assigned to this job, its owner, or a manager who can edit it can text the client.";

const call = () =>
  POST(new NextRequest("http://localhost/api/inspections/insp_1/on-the-way", { method: "POST" }), {
    params: Promise.resolve({ id: "insp_1" }),
  });

/** What the sender gets when it asks, at that moment, whether the caller may still text. */
const scopeNow = () => m.send.mock.calls[0][0].scope();

beforeEach(() => {
  vi.clearAllMocks();
  m.session.mockResolvedValue({ user: { id: "tech_1", role: "USER" } });
  m.tenancy.mockResolvedValue({ ok: true, data: { viaAssignment: true, inspectionManyWhere: ASSIGNED } });
  m.readable.mockResolvedValue({ ok: false, status: 404 });
  m.rate.mockResolvedValue(null);
  m.role.mockReturnValue("USER");
});

describe("POST on-the-way", () => {
  it("explains the cooldown after a client change", async () => {
    m.send.mockResolvedValue({ status: "ALREADY_SENT" });
    expect((await (await call()).json()).data).toEqual({
      status: "ALREADY_SENT",
      message: "A text already went for this job in the last 30 minutes. If the client or their number just changed, try again shortly.",
    });
  });

  it("texts as the signed-in technician and says so", async () => {
    m.send.mockResolvedValue({ status: "SUBMITTED" });
    const res = await call();
    expect(res.status).toBe(200);
    expect(m.send).toHaveBeenCalledWith({ inspectionId: "insp_1", actorUserId: "tech_1", scope: expect.any(Function), kind: "ON_THE_WAY" });
    expect(await scopeNow()).toEqual(ASSIGNED);
    expect((await res.json()).data).toEqual({ status: "SUBMITTED", message: "Text handed to Twilio for delivery." });
  });

  it.each([
    ["USER", "owner_1"],
    ["MANAGER", "manager_1"],
  ])("allows a %s with owner actions without an assignment", async (role, id) => {
    m.session.mockResolvedValue({ user: { id, role } });
    m.role.mockReturnValue(role);
    m.tenancy.mockResolvedValue({ ok: true, data: { viaAssignment: false, inspectionWhere: { id: "insp_1" }, inspectionManyWhere: REACH } });
    m.job.mockResolvedValue({ userId: "owner_1" });
    m.send.mockResolvedValue({ status: "SUBMITTED" });
    expect((await call()).status).toBe(200);
    expect(m.send).toHaveBeenCalledWith(expect.objectContaining({ actorUserId: id }));
    expect(await scopeNow()).toEqual(REACH);
  });

  it("allows the assigned technician who also reaches the job another way", async () => {
    m.session.mockResolvedValue({ user: { id: "tech_1", role: "USER" } });
    m.tenancy.mockResolvedValue({ ok: true, data: { viaAssignment: false, inspectionWhere: { id: "insp_1" }, inspectionManyWhere: REACH } });
    m.job.mockResolvedValue({ userId: "owner_1", technicianId: "tech_1" });
    m.send.mockResolvedValue({ status: "SUBMITTED" });
    expect((await call()).status).toBe(200);
    // Allowed by the assignment, so the assignment is what is re-checked.
    expect(await scopeNow()).toEqual({ AND: [REACH, { technicianId: "tech_1" }] });
  });

  it("a manager demoted, or who loses the job, while the text waits no longer has a reach to send with", async () => {
    m.session.mockResolvedValue({ user: { id: "manager_1", role: "MANAGER" } });
    m.role.mockReturnValue("MANAGER");
    m.tenancy.mockResolvedValue({ ok: true, data: { viaAssignment: false, inspectionWhere: { id: "insp_1" }, inspectionManyWhere: REACH } });
    m.job.mockResolvedValue({ userId: "owner_1" });
    m.send.mockResolvedValue({ status: "SUBMITTED" });
    await call();
    expect(await scopeNow()).toEqual(REACH);
    m.role.mockReturnValue("USER");
    expect(await scopeNow()).toBeNull();
    m.role.mockReturnValue("MANAGER");
    m.tenancy.mockResolvedValue({ ok: false, status: 404 });
    expect(await scopeNow()).toBeNull();
  });

  it("refuses an unassigned team member with write access", async () => {
    m.tenancy.mockResolvedValue({ ok: true, data: { viaAssignment: false, inspectionWhere: { id: "insp_1" }, inspectionManyWhere: REACH } });
    m.job.mockResolvedValue({ userId: "owner_1" });
    const res = await call();
    expect(res.status).toBe(403);
    expect((await res.json()).error.message).toBe(NOT_ALLOWED);
    expect(m.send).not.toHaveBeenCalled();
  });

  it("a demoted manager whose session still says MANAGER is refused", async () => {
    m.session.mockResolvedValue({ user: { id: "manager_1", role: "MANAGER" } });
    m.tenancy.mockResolvedValue({ ok: true, data: { viaAssignment: false, inspectionWhere: { id: "insp_1" }, inspectionManyWhere: REACH } });
    m.job.mockResolvedValue({ userId: "owner_1" });
    expect((await call()).status).toBe(403);
    expect(m.send).not.toHaveBeenCalled();
  });

  it("explains in plain words why nothing was sent", async () => {
    m.send.mockResolvedValue({ status: "SUPPRESSED", reason: "UPDATES_OFF" });
    const body = await (await call()).json();
    expect(body.data).toMatchObject({ status: "SUPPRESSED", reason: "UPDATES_OFF" });
    expect(body.data.message).toMatch(/Texts are off for this job/);
  });

  it("a colleague who can open the job but not edit it is told why", async () => {
    m.session.mockResolvedValue({ user: { id: "manager_1", role: "MANAGER" } });
    m.tenancy.mockResolvedValue({ ok: false, status: 404 });
    m.readable.mockResolvedValue({ ok: true, data: { id: "insp_1" } });
    const res = await call();
    expect(res.status).toBe(403);
    expect((await res.json()).error.message).toBe(NOT_ALLOWED);
    expect(m.send).not.toHaveBeenCalled();
  });

  it("a stranger to the job gets 404 and nothing is sent", async () => {
    m.tenancy.mockResolvedValue({ ok: false, status: 404 });
    expect((await call()).status).toBe(404);
    expect(m.send).not.toHaveBeenCalled();
  });
});
