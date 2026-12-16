import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const m = vi.hoisted(() => ({ session: vi.fn(), tenancy: vi.fn(), job: vi.fn(), send: vi.fn(), rate: vi.fn() }));
vi.mock("next-auth", () => ({ getServerSession: m.session }));
vi.mock("@/lib/prisma", () => ({ prisma: { inspection: { findUnique: m.job } } }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/assert-tenancy", () => ({ assertInspectionAssignedWrite: m.tenancy }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: m.rate }));
vi.mock("@/lib/sms/client-texts", async (orig) => ({
  ...(await orig<typeof import("@/lib/sms/client-texts")>()),
  sendClientText: m.send,
}));

import { POST } from "../route";

const call = () =>
  POST(new NextRequest("http://localhost/api/inspections/insp_1/on-the-way", { method: "POST" }), {
    params: Promise.resolve({ id: "insp_1" }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  m.session.mockResolvedValue({ user: { id: "tech_1", role: "USER" } });
  m.tenancy.mockResolvedValue({ ok: true, data: { viaAssignment: true } });
  m.rate.mockResolvedValue(null);
});

describe("POST on-the-way", () => {
  it("explains the cooldown after a client change", async () => {
    m.send.mockResolvedValue({ status: "RECENTLY_SENT_OTHER" });
    expect((await (await call()).json()).data).toEqual({
      status: "RECENTLY_SENT_OTHER",
      message: "A text went to the previous client on this job less than 30 minutes ago. Try again shortly.",
    });
  });

  it("texts as the signed-in technician and says so", async () => {
    m.send.mockResolvedValue({ status: "SUBMITTED" });
    const res = await call();
    expect(res.status).toBe(200);
    expect(m.send).toHaveBeenCalledWith({ inspectionId: "insp_1", actorUserId: "tech_1", kind: "ON_THE_WAY" });
    expect((await res.json()).data).toEqual({ status: "SUBMITTED", message: "Text handed to Twilio for delivery." });
  });

  it.each([
    ["USER", "owner_1"],
    ["MANAGER", "manager_1"],
  ])("allows a %s with owner actions without an assignment", async (role, id) => {
    m.session.mockResolvedValue({ user: { id, role } });
    m.tenancy.mockResolvedValue({ ok: true, data: { viaAssignment: false, inspectionWhere: { id: "insp_1" } } });
    m.job.mockResolvedValue({ userId: "owner_1" });
    m.send.mockResolvedValue({ status: "SUBMITTED" });
    expect((await call()).status).toBe(200);
    expect(m.send).toHaveBeenCalledWith(expect.objectContaining({ actorUserId: id }));
  });

  it("allows the assigned technician who also reaches the job another way", async () => {
    m.session.mockResolvedValue({ user: { id: "tech_1", role: "USER" } });
    m.tenancy.mockResolvedValue({ ok: true, data: { viaAssignment: false, inspectionWhere: { id: "insp_1" } } });
    m.job.mockResolvedValue({ userId: "owner_1", technicianId: "tech_1" });
    m.send.mockResolvedValue({ status: "SUBMITTED" });
    expect((await call()).status).toBe(200);
  });

  it("refuses an unassigned team member with write access", async () => {
    m.tenancy.mockResolvedValue({ ok: true, data: { viaAssignment: false, inspectionWhere: { id: "insp_1" } } });
    m.job.mockResolvedValue({ userId: "owner_1" });
    const res = await call();
    expect(res.status).toBe(403);
    expect((await res.json()).error.message).toBe(
      "Only the technician assigned to this job, the owner or a manager can text the client.",
    );
    expect(m.send).not.toHaveBeenCalled();
  });

  it("explains in plain words why nothing was sent", async () => {
    m.send.mockResolvedValue({ status: "SUPPRESSED", reason: "UPDATES_OFF" });
    const body = await (await call()).json();
    expect(body.data).toMatchObject({ status: "SUPPRESSED", reason: "UPDATES_OFF" });
    expect(body.data.message).toMatch(/Texts are off for this job/);
  });

  it("a stranger to the job gets 404 and nothing is sent", async () => {
    m.tenancy.mockResolvedValue({ ok: false, status: 404 });
    expect((await call()).status).toBe(404);
    expect(m.send).not.toHaveBeenCalled();
  });
});
