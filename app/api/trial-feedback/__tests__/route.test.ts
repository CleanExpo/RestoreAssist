import { NextRequest, NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const recordTrialFeedback = vi.fn();
const setTrialEmails = vi.fn();
const after = vi.fn();

vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: (...a: unknown[]) => after(...a),
}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: vi.fn().mockResolvedValue(null) }));
vi.mock("@/lib/founding-trial/feedback", () => ({
  recordTrialFeedback: (...a: unknown[]) => recordTrialFeedback(...a),
  setTrialEmails: (...a: unknown[]) => setTrialEmails(...a),
}));

import { feedbackToken } from "@/lib/founding-trial/feedback-link";
import { applyRateLimit } from "@/lib/rate-limiter";
import { POST } from "../route";

const TRIAL = { enrolmentId: "enr1", startedAt: new Date("2027-01-04T00:00:00Z"), sentTo: "mark" };
const limit = vi.mocked(applyRateLimit);

function post(token: string, fields: Record<string, string>, query = "") {
  return POST(
    new NextRequest(`http://localhost/api/trial-feedback?token=${encodeURIComponent(token)}${query}`, {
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
  setTrialEmails.mockResolvedValue(true);
});

describe("POST /api/trial-feedback", () => {
  it("records for the business the token names, whatever the form says", async () => {
    const res = await post(feedbackToken(TRIAL), { answer: "ok", text: "hi", enrolmentId: "enr2" });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/trial-feedback?done=1");
    expect(recordTrialFeedback).toHaveBeenCalledWith({}, { ...TRIAL, answer: "ok", text: "hi" });
    expect(after).toHaveBeenCalledOnce();
  });

  it("refuses a forged token and writes nothing", async () => {
    expect((await post("enr1.forged", { answer: "ok" })).status).toBe(400);
    expect(recordTrialFeedback).not.toHaveBeenCalled();
  });

  it("turns the emails off and on for the business the token names, and records no feedback", async () => {
    const token = feedbackToken(TRIAL);
    const res = await post(token, {}, "&emails=stop");
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toContain("emails=stop&done=1");
    await post(token, {}, "&emails=start");
    expect(setTrialEmails.mock.calls).toEqual([[{}, TRIAL, false], [{}, TRIAL, true]]);
    expect((await post("enr1.forged", {}, "&emails=stop")).status).toBe(400);
    expect(setTrialEmails).toHaveBeenCalledTimes(2);
    expect(recordTrialFeedback).not.toHaveBeenCalled();
  });

  it("does not say the emails are on again when an old link was refused", async () => {
    setTrialEmails.mockResolvedValue(false);
    const location = (await post(feedbackToken(TRIAL), {}, "&emails=start")).headers.get("location");
    expect(location).toContain("emails=start");
    expect(location).not.toContain("done");
  });

  it("answers a mail app's own Unsubscribe button without a redirect", async () => {
    const res = await post(feedbackToken(TRIAL), { "List-Unsubscribe": "One-Click" }, "&emails=stop");
    expect(res.status).toBe(200);
    expect(setTrialEmails).toHaveBeenCalledWith({}, TRIAL, false);
  });

  it("always lets a business stop the emails, whatever the limits or the form", async () => {
    limit.mockResolvedValue(NextResponse.json({}, { status: 429 }));
    const url = `http://localhost/api/trial-feedback?token=${encodeURIComponent(feedbackToken(TRIAL))}&emails=stop`;
    expect((await POST(new NextRequest(url, { method: "POST" }))).status).toBe(303);
    expect(setTrialEmails).toHaveBeenCalledWith({}, TRIAL, false);
    expect((await post(feedbackToken(TRIAL), { answer: "ok" })).status).toBe(429);
    // Turning them on again can wait.
    expect((await post(feedbackToken(TRIAL), {}, "&emails=start")).status).toBe(429);
    expect(setTrialEmails).toHaveBeenCalledTimes(1);
    limit.mockResolvedValue(null);
  });

  it("sends someone with an earlier trial's link to a page that says so", async () => {
    recordTrialFeedback.mockResolvedValue({ ok: false, reason: "earlier_trial" });
    const res = await post(feedbackToken(TRIAL), { answer: "ok" });
    expect(res.headers.get("location")).toMatch(/^\/trial-feedback\?token=[^&]+$/);
    recordTrialFeedback.mockResolvedValue({ ok: false, reason: "not_enrolled" });
    expect((await post(feedbackToken(TRIAL), { answer: "ok" })).headers.get("location")).toBe("/trial-feedback?gone=1");
  });

  it("says so when the form did not arrive whole", async () => {
    const res = await POST(
      new NextRequest(`http://localhost/api/trial-feedback?token=${encodeURIComponent(feedbackToken(TRIAL))}`, {
        method: "POST",
        body: "{}",
        headers: { "content-type": "application/json" },
      }),
    );
    expect(res.status).toBe(400);
    expect(recordTrialFeedback).not.toHaveBeenCalled();
  });

  it("sends an empty form back with the link intact", async () => {
    recordTrialFeedback.mockResolvedValue({ ok: false, reason: "empty" });
    const token = feedbackToken(TRIAL);
    const res = await post(token, {});
    const back = new URL(res.headers.get("location")!, "http://localhost");
    expect(back.searchParams.get("token")).toBe(token);
    expect(back.searchParams.get("missing")).toBe("1");
  });
});
