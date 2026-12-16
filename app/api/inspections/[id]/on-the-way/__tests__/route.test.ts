import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const m = vi.hoisted(() => ({ tenancy: vi.fn(), send: vi.fn(), rate: vi.fn() }));
vi.mock("next-auth", () => ({ getServerSession: async () => ({ user: { id: "tech_1" } }) }));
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
  m.tenancy.mockResolvedValue({ ok: true, data: {} });
  m.rate.mockResolvedValue(null);
});

describe("POST on-the-way", () => {
  it("texts as the signed-in technician and says so", async () => {
    m.send.mockResolvedValue({ status: "SUBMITTED" });
    const res = await call();
    expect(res.status).toBe(200);
    expect(m.send).toHaveBeenCalledWith({ inspectionId: "insp_1", actorUserId: "tech_1", kind: "ON_THE_WAY" });
    expect((await res.json()).data).toEqual({ status: "SUBMITTED", message: "Text handed to Twilio for delivery." });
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
