import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const recordTrialFeedback = vi.fn();
const after = vi.fn();

vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: (...a: unknown[]) => after(...a),
}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: vi.fn().mockResolvedValue(null) }));
vi.mock("@/lib/founding-trial/feedback", () => ({
  recordTrialFeedback: (...a: unknown[]) => recordTrialFeedback(...a),
}));

import { feedbackToken } from "@/lib/founding-trial/feedback-link";
import { POST } from "../route";

function post(token: string, fields: Record<string, string>) {
  return POST(
    new NextRequest(`http://localhost/api/trial-feedback?token=${encodeURIComponent(token)}`, {
      method: "POST",
      body: new URLSearchParams(fields),
      headers: { "content-type": "application/x-www-form-urlencoded" },
    }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("NEXTAUTH_SECRET", "test-secret");
  recordTrialFeedback.mockResolvedValue({ ok: true, feedbackId: "f1", repeat: false });
});

describe("POST /api/trial-feedback", () => {
  it("records for the business the token names, whatever the form says", async () => {
    const res = await post(feedbackToken("enr1"), { answer: "ok", text: "hi", enrolmentId: "enr2" });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/trial-feedback?done=1");
    expect(recordTrialFeedback).toHaveBeenCalledWith({}, { enrolmentId: "enr1", answer: "ok", text: "hi" });
    expect(after).toHaveBeenCalledOnce();
  });

  it("refuses a forged token and writes nothing", async () => {
    expect((await post("enr1.forged", { answer: "ok" })).status).toBe(400);
    expect(recordTrialFeedback).not.toHaveBeenCalled();
  });

  it("sends an empty form back with the link intact", async () => {
    recordTrialFeedback.mockResolvedValue({ ok: false, reason: "empty" });
    const token = feedbackToken("enr1");
    const res = await post(token, {});
    const back = new URL(res.headers.get("location")!, "http://localhost");
    expect(back.searchParams.get("token")).toBe(token);
    expect(back.searchParams.get("missing")).toBe("1");
  });
});
