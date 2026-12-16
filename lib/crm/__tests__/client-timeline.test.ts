import { describe, expect, it } from "vitest";
import { MAX_TIMELINE_EVENTS, buildClientTimeline } from "../client-timeline";

const job = (id: string, created: string, completed: string | null = null) => ({
  id,
  inspectionNumber: `NIR-${id}`,
  propertyAddress: "1 Harbour St",
  claimType: "FIRE",
  createdAt: new Date(created),
  completedAt: completed ? new Date(completed) : null,
});

describe("buildClientTimeline", () => {
  it("leaves out suppressed emails and emails for other jobs", () => {
    const ev = buildClientTimeline(
      [job("a", "2026-01-01")],
      [
        { inspectionId: "a", createdAt: new Date("2026-01-02"), status: "SUPPRESSED", eventType: "STEP_TRANSITION" },
        { inspectionId: "zzz", createdAt: new Date("2026-01-03"), status: "SENT", eventType: "STEP_TRANSITION" },
      ],
    );
    expect(ev.map((e) => e.kind)).toEqual(["job_opened"]);
  });

  it("orders newest first across jobs and caps the length", () => {
    const jobs = Array.from({ length: 80 }, (_, n) => job(String(n), `2026-01-01T00:00:${String(n % 60).padStart(2, "0")}Z`, "2026-06-01"));
    const ev = buildClientTimeline(jobs, []);
    expect(ev).toHaveLength(MAX_TIMELINE_EVENTS);
    for (let k = 1; k < ev.length; k++) expect(ev[k - 1].at >= ev[k].at).toBe(true);
  });

  it("labels an unknown claim type as restoration", () => {
    expect(buildClientTimeline([{ ...job("a", "2026-01-01"), claimType: null }], [])[0].title).toMatch(/^Restoration job/);
  });
});

describe("texts on the client timeline", () => {
  it("shows a recipient's historical text without adding the reassigned job or its emails", () => {
    const row = {
      inspectionId: "old", inspection: { inspectionNumber: "NIR-old" },
      createdAt: new Date(), status: "SENT",
    };
    const events = buildClientTimeline([], [
      { ...row, channel: "SMS", eventType: "SMS_ON_THE_WAY" },
      { ...row, channel: "EMAIL", eventType: "STEP_TRANSITION" },
    ]);
    expect(events.map(e => e.title)).toEqual(["Text sent: technician on the way (NIR-old)"]);
  });

  it.each([
    ["SUBMITTED", "Text handed to Twilio"],
    ["SENT", "Text sent"],
  ])("shows %s texts and excludes submitted emails", (status, label) => {
    const events = buildClientTimeline(
      [job("a", "2026-12-01T00:00:00Z")],
      [
        { inspectionId: "a", createdAt: new Date("2026-12-02T00:00:00Z"), status, eventType: "SMS_ON_THE_WAY", channel: "SMS" },
        { inspectionId: "a", createdAt: new Date("2026-12-03T00:00:00Z"), status, eventType: "SMS_VISIT_BOOKED", channel: "SMS" },
        { inspectionId: "a", createdAt: new Date("2026-12-04"), status: "SUBMITTED", eventType: "STEP_TRANSITION", channel: "EMAIL" },
      ],
    );
    expect(events.filter((e) => e.kind === "sms_sent").map((e) => e.title)).toEqual([
      `${label}: site visit booked (NIR-a)`,
      `${label}: technician on the way (NIR-a)`,
    ]);
    expect(events.some((e) => e.kind === "email_sent")).toBe(false);
  });
});
