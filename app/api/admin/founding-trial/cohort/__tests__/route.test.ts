import { NextRequest, NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const verifyPlatformSupportOperator = vi.fn();
const applyFounderDecision = vi.fn();
const cohort = vi.fn();
const trialRecords = vi.fn();
const deliverTrialMail = vi.fn();
const recordTrialFeedback = vi.fn();

vi.mock("next-auth", () => ({ getServerSession: vi.fn().mockResolvedValue({ user: { id: "u1" } }) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/prisma", () => ({ prisma: { foundingTrialEnrolment: { findUnique: async () => ({ id: "e1" }) } } }));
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

vi.mock("@/lib/founding-trial/records", async (original) => ({
  ...(await original<typeof import("@/lib/founding-trial/records")>()),
  trialRecords: (...a: unknown[]) => trialRecords(...a),
}));
vi.mock("@/lib/founding-trial/delivery", async (original) => ({
  ...(await original<typeof import("@/lib/founding-trial/delivery")>()),
  deliverTrialMail: (...a: unknown[]) => deliverTrialMail(...a),
}));
vi.mock("@/lib/founding-trial/feedback", async (original) => ({
  ...(await original<typeof import("@/lib/founding-trial/feedback")>()),
  recordTrialFeedback: (...a: unknown[]) => recordTrialFeedback(...a),
}));

import { EmailDeliveryRejected } from "@/lib/email-delivery-errors";
import { GET, POST } from "../route";

/** The close these tests make, unless they say otherwise. */
const closed = { ownerId: "u9", startedAt: new Date(0), closedAt: new Date(1), trialEndsAt: new Date(1), reason: "silent" };
const closing = (over: object = {}) =>
  applyFounderDecision.mockResolvedValue({ ok: true, enrolmentId: "e1", closed: { ...closed, ...over } });
/** What is on record when the email about it is written. */
const onRecord = (over: object = {}, owner: object = {}) => ({
  businessName: "Biz",
  jobs: 0,
  row: {
    id: "e1",
    startedAt: new Date(0),
    closedAt: new Date(1),
    emailsStoppedAt: null,
    organization: {
      timezone: "Australia/Brisbane",
      owner: { id: "u9", name: "Sam", email: "s@example.test", subscriptionStatus: "EXPIRED", trialEndsAt: new Date(1), ...owner },
    },
    ...over,
  },
  lastFeedbackAt: null,
  history: { uncertain: new Set(), mailed: new Map() },
});

const post = (body: unknown) =>
  POST(new NextRequest("http://localhost/api/admin/founding-trial/cohort", { method: "POST", body: JSON.stringify(body) }));

beforeEach(() => {
  vi.clearAllMocks();
  verifyPlatformSupportOperator.mockResolvedValue({ user: { id: "u1", role: "ADMIN" } });
  closing();
  trialRecords.mockResolvedValue([]);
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
    expect(applyFounderDecision.mock.calls[0].slice(1, 3)).toEqual(["o1", "extra_week"]);
    expect((await post({ organizationId: "o1", action: "delete" })).status).toBe(400);
    expect((await post({ action: "close" })).status).toBe(400);
  });

  it("passes on what the founder saw when closing", async () => {
    const seenFeedbackAt = "2027-01-01T00:00:00.000Z";
    const seenEndsAt = "2027-03-01T00:00:00.000Z";
    const seenUpdatedAt = "2026-12-01T00:00:00.000Z";
    await post({ organizationId: "o1", action: "close", early: true, seenEndsAt, seenFeedbackAt, seenUpdatedAt, seenOwnerEmail: "s@example.test" });
    await post({ organizationId: "o1", action: "close" });
    await post({ organizationId: "o1", action: "close", ended: true, seenEndsAt, seenFeedbackAt: null, seenUpdatedAt, seenOwnerEmail: "s@example.test" });
    expect(applyFounderDecision.mock.calls.map((c) => c[4])).toEqual([
      { early: true, ended: false, seenEndsAt, seenFeedbackAt, seenUpdatedAt, seenOwnerEmail: "s@example.test" },
      // No time of change matches no trial, so nothing is closed.
      { early: false, ended: false, seenEndsAt: null, seenFeedbackAt: null, seenUpdatedAt: "", seenOwnerEmail: null },
      { early: false, ended: true, seenEndsAt, seenFeedbackAt: null, seenUpdatedAt, seenOwnerEmail: "s@example.test" },
    ]);
  });

  it("gives a clock to be read after the wait, not the time of the press", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2027-03-01T00:00:00Z"));
      await post({ organizationId: "o1", action: "close", early: true });
      const later = new Date("2027-03-01T00:00:09Z");
      vi.setSystemTime(later);
      const clock = applyFounderDecision.mock.calls[0][3] as () => Date;
      expect(clock()).toEqual(later);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not say a trial is closed when it was reopened first", async () => {
    trialRecords.mockResolvedValue([onRecord({ closedAt: null })]);
    const res = await post({ organizationId: "o1", action: "close" });
    expect((await res.json()).data).toEqual({ ok: true, email: "reopened" });
    expect(deliverTrialMail).not.toHaveBeenCalled();
  });

  it("says what became of the email that tells them", async () => {
    vi.stubEnv("NEXTAUTH_SECRET", "test-secret");
    const close = async () => (await (await post({ organizationId: "o1", action: "close" })).json()).data.email;
    trialRecords.mockResolvedValue([onRecord()]);
    for (const [reason, subject] of [
      ["silent", "Your RestoreAssist trial has been closed"],
      ["early", "Your RestoreAssist trial has been closed"],
      ["ended", "Your RestoreAssist trial has ended"],
    ]) {
      closing({ reason });
      expect(await close()).toBe("sent");
      const { key, mail } = deliverTrialMail.mock.lastCall![0];
      expect([key, mail.subject]).toEqual([`closed:${new Date(1).toISOString()}`, subject]);
      // Silence is given as the reason only when it was the reason.
      expect([reason, /had not heard from you/.test(JSON.stringify(mail))]).toEqual([reason, reason === "silent"]);
    }
    vi.spyOn(console, "error").mockImplementation(() => {});
    deliverTrialMail.mockRejectedValueOnce(new EmailDeliveryRejected("550"));
    expect(await close()).toBe("failed");
    deliverTrialMail.mockRejectedValueOnce(new Error("timeout"));
    expect(await close()).toBe("unconfirmed");
    deliverTrialMail.mockClear();
    trialRecords.mockResolvedValue([onRecord({ emailsStoppedAt: new Date(0) })]);
    expect(await close()).toBe("emails_off");
    expect(deliverTrialMail).not.toHaveBeenCalled();
  });

  it("looks again before the closed email leaves, and says what it found", async () => {
    vi.stubEnv("NEXTAUTH_SECRET", "test-secret");
    deliverTrialMail.mockImplementation(({ send, mail }) => send(mail));
    for (const [then, said] of [
      [onRecord({ emailsStoppedAt: new Date(2) }), "emails_off"],
      [onRecord({ closedAt: null }), "reopened"],
      // Another trial since, closed in its turn. That one has its own email.
      [onRecord({ closedAt: new Date(9) }), "changed"],
      [onRecord({ startedAt: new Date(1) }), "changed"],
      // And one that is running now: granted, not reopened.
      [onRecord({ startedAt: new Date(1), closedAt: null }), "changed"],
      [undefined, "changed"],
      [onRecord({}, { subscriptionId: "sub_1" }), "subscribed"],
      [onRecord({}, { id: "u10", email: "new-owner@example.test" }), "changed"],
      // Given a trial again, for another of their businesses.
      [onRecord({}, { subscriptionStatus: "TRIAL", trialEndsAt: new Date(99) }), "changed"],
      [onRecord({}, { trialEndsAt: new Date(99) }), "changed"],
      [onRecord({}, { subscriptionStatus: "TRIAL" }), "changed"],
    ] as const) {
      // Found as it is about to leave, and found before it is written.
      for (const reads of [[onRecord(), then], [then]]) {
        trialRecords.mockReset();
        deliverTrialMail.mockClear();
        for (const read of reads) trialRecords.mockResolvedValueOnce([read]);
        const res = await post({ organizationId: "o1", action: "close" });
        expect((await res.json()).data.email).toBe(said);
        expect(deliverTrialMail).toHaveBeenCalledTimes(reads.length - 1);
      }
    }
  });

  it("sends the closed email to a new address that arrived as it was leaving", async () => {
    vi.stubEnv("NEXTAUTH_SECRET", "test-secret");
    const at = (email: string) => onRecord({}, { email });
    const [old, moved] = [at("old@example.test"), at("new@example.test")];
    trialRecords.mockResolvedValueOnce([old]).mockResolvedValue([moved]);
    deliverTrialMail.mockImplementationOnce(({ send, mail }) => send(mail)).mockResolvedValueOnce(undefined);
    const res = await post({ organizationId: "o1", action: "close" });
    expect((await res.json()).data.email).toBe("sent");
    expect(deliverTrialMail.mock.calls.map(([d]) => d.mail.to)).toEqual(["old@example.test", "new@example.test"]);
  });

  it("gives up on an address that never stops changing, and says the email did not go", async () => {
    vi.stubEnv("NEXTAUTH_SECRET", "test-secret");
    vi.spyOn(console, "error").mockImplementation(() => {});
    let n = 0;
    trialRecords.mockImplementation(async () => [onRecord({}, { email: `${n++}@example.test` })]);
    deliverTrialMail.mockImplementation(({ send, mail }) => send(mail));
    const res = await post({ organizationId: "o1", action: "close" });
    expect((await res.json()).data.email).toBe("failed");
    expect(deliverTrialMail).toHaveBeenCalledTimes(3);
  });

  it("turns emails on only with how they asked, and passes on who pressed it", async () => {
    expect((await post({ organizationId: "o1", action: "emails_on" })).status).toBe(400);
    expect((await post({ organizationId: "o1", action: "emails_on", askedBy: "hunch" })).status).toBe(400);
    expect(applyFounderDecision).not.toHaveBeenCalled();
    expect((await post({ organizationId: "o1", action: "emails_on", askedBy: "phone" })).status).toBe(200);
    expect(applyFounderDecision.mock.calls[0][5]).toEqual({ staffUserId: "u1", askedBy: "phone" });
  });

  it("ties what a business said on the phone to the trial on the page", async () => {
    recordTrialFeedback.mockResolvedValue({ ok: false, reason: "earlier_trial" });
    const startedAt = "2026-12-01T00:00:00.000Z";
    const res = await post({ organizationId: "o1", action: "add_feedback", startedAt, text: "Rang them" });
    expect(res.status).toBe(409);
    expect(JSON.stringify(await res.json())).toContain("A new trial has started since you opened the page.");
    await post({ organizationId: "o1", action: "add_feedback", text: "Rang them" });
    const [seen, notSaid] = recordTrialFeedback.mock.calls.map((c) => c[1].startedAt as Date);
    expect(seen).toEqual(new Date(startedAt));
    // A page that does not say which trial matches none.
    expect(notSaid.getTime()).toBeNaN();
  });

  it("says why when a decision cannot stand", async () => {
    applyFounderDecision.mockResolvedValue({ ok: false, reason: "This trial is closed." });
    const res = await post({ organizationId: "o1", action: "pause_feedback" });
    expect(res.status).toBe(409);
    expect(JSON.stringify(await res.json())).toContain("This trial is closed.");
  });
});
