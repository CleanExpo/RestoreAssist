import { NextRequest, NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const verifyPlatformSupportOperator = vi.fn();
const applyFounderDecision = vi.fn();
const cohort = vi.fn();

vi.mock("next-auth", () => ({ getServerSession: vi.fn().mockResolvedValue({ user: { id: "u1" } }) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/csrf", () => ({ validateCsrf: () => null }));
vi.mock("@/lib/admin-auth", () => ({
  verifyAdminFromDb: vi.fn().mockResolvedValue({ user: { id: "u1", role: "ADMIN" } }),
  verifyPlatformSupportOperator: (...a: unknown[]) => verifyPlatformSupportOperator(...a),
}));
vi.mock("@/lib/founding-trial/cohort", () => ({ cohort: (...a: unknown[]) => cohort(...a) }));
vi.mock("@/lib/founding-trial/enrolment", async (original) => ({
  ...(await original<typeof import("@/lib/founding-trial/enrolment")>()),
  applyFounderDecision: (...a: unknown[]) => applyFounderDecision(...a),
}));

import { GET, POST } from "../route";

const post = (body: unknown) =>
  POST(new NextRequest("http://localhost/api/admin/founding-trial/cohort", { method: "POST", body: JSON.stringify(body) }));

beforeEach(() => {
  vi.clearAllMocks();
  verifyPlatformSupportOperator.mockResolvedValue({ user: { id: "u1", role: "ADMIN" } });
  applyFounderDecision.mockResolvedValue({ ok: true, enrolmentId: "e1" });
});

describe("/api/admin/founding-trial/cohort", () => {
  it("refuses a business's own admin, who is not RestoreAssist staff", async () => {
    verifyPlatformSupportOperator.mockResolvedValue({ response: NextResponse.json({}, { status: 403 }) });
    const list = await GET(new NextRequest("http://localhost/api/admin/founding-trial/cohort"));
    expect(list.status).toBe(403);
    expect((await post({ organizationId: "o1", action: "close" })).status).toBe(403);
    expect(cohort).not.toHaveBeenCalled();
    expect(applyFounderDecision).not.toHaveBeenCalled();
  });

  it("carries out a known decision and refuses anything else", async () => {
    expect((await post({ organizationId: "o1", action: "extra_week" })).status).toBe(200);
    expect(applyFounderDecision.mock.calls[0].slice(0, 3)).toEqual([{}, "o1", "extra_week"]);
    expect((await post({ organizationId: "o1", action: "delete" })).status).toBe(400);
    expect((await post({ action: "close" })).status).toBe(400);
  });

  it("passes on what the founder saw when closing", async () => {
    const seenFeedbackAt = "2027-01-01T00:00:00.000Z";
    await post({ organizationId: "o1", action: "close", early: true, seenFeedbackAt });
    await post({ organizationId: "o1", action: "close" });
    expect(applyFounderDecision.mock.calls.map((c) => c[4])).toEqual([
      { early: true, seenFeedbackAt },
      { early: false, seenFeedbackAt: null },
    ]);
  });

  it("says why when a decision cannot stand", async () => {
    applyFounderDecision.mockResolvedValue({ ok: false, reason: "This trial is closed." });
    const res = await post({ organizationId: "o1", action: "pause_feedback" });
    expect(res.status).toBe(409);
    expect(JSON.stringify(await res.json())).toContain("This trial is closed.");
  });
});
