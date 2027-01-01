import { describe, expect, it } from "vitest";
import {
  buildOwnerSummary,
  MAX_NAMED_JOBS,
  MAX_SCRIPT_WORDS,
  STUCK_AFTER_DAYS,
  type SummaryJobInput,
} from "../build";

// 17 Dec 2026, 18:00 in Brisbane (UTC+10).
const NOW = new Date("2026-12-17T08:00:00Z");
const DAY = 86_400_000;

const job = (over: Partial<SummaryJobInput> = {}): SummaryJobInput => ({
  jobNumber: "NIR-2026-12-0001",
  status: "SCOPED",
  updatedAt: new Date(NOW.getTime() - 2 * 3_600_000),
  moistureReadingCount: 3,
  photoCount: 5,
  classificationCount: 1,
  ...over,
});

describe("buildOwnerSummary", () => {
  it("says so plainly when there are no open jobs", () => {
    const s = buildOwnerSummary([], NOW);
    expect(s.openJobs).toBe(0);
    expect(s.script).toBe("Good evening. There are no open jobs tonight.");
  });

  it("counts a job touched earlier today (Brisbane time) as moved today", () => {
    const s = buildOwnerSummary([job()], NOW);
    expect(s.movedToday).toBe(1);
    expect(s.jobs[0].movedToday).toBe(true);
    expect(s.script).toContain("It moved today.");
  });

  it("uses the business's local day, not UTC, for 'today'", () => {
    // 23:30 UTC on 16 Dec is 09:30 on 17 Dec in Brisbane: today, not yesterday.
    const s = buildOwnerSummary([job({ updatedAt: new Date("2026-12-16T23:30:00Z") })], NOW);
    expect(s.jobs[0].movedToday).toBe(true);
  });

  it(`marks a job idle for ${STUCK_AFTER_DAYS}+ days as stuck and names it first`, () => {
    const s = buildOwnerSummary(
      [
        job({ jobNumber: "A" }),
        job({ jobNumber: "B", updatedAt: new Date(NOW.getTime() - 5 * DAY) }),
      ],
      NOW,
    );
    expect(s.stuck).toBe(1);
    expect(s.jobs[0].jobNumber).toBe("B");
    expect(s.jobs[0].stuckDays).toBe(5);
    expect(s.script).toContain("Job B is scoped. Nothing has happened for 5 days.");
  });

  it("does not call a job idle for less than the threshold stuck", () => {
    const s = buildOwnerSummary(
      [job({ updatedAt: new Date(NOW.getTime() - (STUCK_AFTER_DAYS - 1) * DAY - 3_600_000) })],
      NOW,
    );
    expect(s.stuck).toBe(0);
  });

  it("lists what is missing in plain words", () => {
    const s = buildOwnerSummary(
      [job({ moistureReadingCount: 0, photoCount: 0, classificationCount: 0 })],
      NOW,
    );
    expect(s.withGaps).toBe(1);
    expect(s.script).toContain("Still missing: moisture readings, photos and water category.");
  });

  it("names at most a handful of jobs and counts the rest", () => {
    const many = Array.from({ length: MAX_NAMED_JOBS + 3 }, (_, i) => job({ jobNumber: `J${i}` }));
    const s = buildOwnerSummary(many, NOW);
    expect(s.script).toContain("3 other jobs are on track.");
  });

  it("keeps the script near two minutes and free of addresses and standards names", () => {
    const many = Array.from({ length: 50 }, (_, i) =>
      job({ jobNumber: `J${i}`, moistureReadingCount: 0, updatedAt: new Date(NOW.getTime() - 9 * DAY) }),
    );
    const s = buildOwnerSummary(many, NOW);
    expect(s.script.split(/\s+/).length).toBeLessThanOrEqual(MAX_SCRIPT_WORDS);
    expect(s.script).not.toMatch(/IICRC|S500/);
  });
});
