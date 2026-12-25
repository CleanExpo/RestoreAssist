import { describe, expect, it } from "vitest";
import {
  calendarDays,
  endNoticeKey,
  feedbackKey,
  finalWeekEnd,
  hadTheirTime,
  whatIsDue,
  type TrialFacts,
} from "../policy";

const TZ = "Australia/Brisbane";
// Monday 4 January 2027, 8:11 am in Brisbane.
const START = new Date("2027-01-03T22:11:00Z");
const day = (n: number, from = START) => new Date(from.getTime() + n * 24 * 60 * 60 * 1000);
const END = day(90);

const facts = (over: Partial<TrialFacts>): TrialFacts => ({
  now: START,
  timezone: TZ,
  startedAt: START,
  endsAt: END,
  lastFeedbackAt: null,
  silenceResetAt: null,
  feedbackPaused: false,
  emailsStopped: false,
  finalWeekUntil: null,
  readyToCloseAt: null,
  mailed: new Map(),
  uncertain: new Set(),
  lastMailAt: null,
  ...over,
});

/** Runs every morning, treating each email as delivered. */
function everyDay(over: Partial<TrialFacts> = {}) {
  const mailed = new Map<string, Date>();
  const log: string[] = [];
  let state = facts({ ...over, mailed });
  for (let n = 1; n < 90; n++) {
    const now = day(n);
    let due = whatIsDue({ ...state, now });
    if (due.kind === "ready_to_close") {
      log.push(`${n}:ready_to_close`);
      state = { ...state, readyToCloseAt: now };
      due = whatIsDue({ ...state, now });
    }
    if (due.kind === "end_notice" || due.kind === "feedback") {
      mailed.set(due.key, now);
      state = { ...state, lastMailAt: now };
      if (due.kind === "feedback" && due.step === "final_week") {
        state = { ...state, finalWeekUntil: finalWeekEnd(now) };
      }
    }
    if (due.kind !== "nothing") {
      log.push(`${n}:${due.kind === "end_notice" ? due.notice : due.kind === "feedback" ? due.step : due.kind}`);
    }
  }
  return log;
}

describe("Founding Trial policy", () => {
  it("sends nothing to a business that turned the emails off, and never moves it toward closing", () => {
    expect(everyDay({ emailsStopped: true })).toEqual([]);
  });

  it("tells a business that answers nothing exactly this, and never closes it", () => {
    expect(everyDay()).toEqual([
      "7:weekly",
      "14:reminder",
      "21:weekly_after_reminder",
      "28:final_week",
      "32:final_nudge",
      "35:ready_to_close",
      "75:15",
      "80:10",
      "85:5",
      "87:3",
      "88:2",
      "89:1",
    ]);
  });

  it("sends only the end notices while feedback emails are paused", () => {
    expect(everyDay({ feedbackPaused: true })).toEqual(["75:15", "80:10", "85:5", "87:3", "88:2", "89:1"]);
  });

  it("counts days on the business's calendar, so the last chance is always the day before", () => {
    // Ends 5 pm: 33 hours away, but a person calls that tomorrow.
    const endsAt = new Date("2027-04-04T07:00:00Z");
    const now = new Date("2027-04-02T22:11:00Z");
    expect(calendarDays(now, endsAt, TZ)).toBe(1);
    expect(whatIsDue(facts({ now, endsAt, readyToCloseAt: now }))).toMatchObject({ kind: "end_notice", notice: 1, daysLeft: 1 });
  });

  it("catches up a missed notice with the true days left, and only the tightest one", () => {
    expect(whatIsDue(facts({ now: day(86) }))).toMatchObject({ notice: 5, daysLeft: 4 });
    const sent = new Map([[endNoticeKey(END, 5), day(85)]]);
    expect(whatIsDue(facts({ now: day(86), mailed: sent, feedbackPaused: true }))).toEqual({
      kind: "nothing",
    });
  });

  it("never repeats an end notice when the business changes its time zone, whatever hour the trial ends", () => {
    const HOUR = 60 * 60 * 1000;
    const zones = ["Australia/Sydney", "Australia/Perth", "Australia/Brisbane", "Pacific/Auckland"];
    for (const from of zones) {
      for (const to of zones.filter((z) => z !== from)) {
        for (let hour = 0; hour < 24; hour++) {
          const endsAt = new Date(END.getTime() + hour * HOUR);
          for (const sentWith of [15, 10, 5, 3, 2, 1]) {
            const now = new Date(START.getTime() + (90 - sentWith) * 24 * HOUR);
            const base = { endsAt, feedbackPaused: true };
            const first = whatIsDue(facts({ ...base, now, timezone: from }));
            if (first.kind !== "end_notice") continue;
            const mailed = new Map([[first.key, now]]);
            const next = whatIsDue(facts({ ...base, now: new Date(now.getTime() + HOUR), timezone: to, mailed }));
            // Only a closer notice may follow, never the same one or an earlier one.
            if (next.kind === "end_notice") expect(next.notice).toBeLessThan(first.notice);
          }
        }
      }
    }
  });

  it("lets an extra week finish, though a move east brings the last days forward", () => {
    // It ends with 4 days left in Perth. In Brisbane it is already the next day.
    const endsAt = new Date("2027-04-05T02:00:00Z");
    const finalWeekUntil = new Date("2027-04-01T15:30:00Z");
    const state = { endsAt, finalWeekUntil, timezone: TZ };
    const early = new Date("2027-04-01T15:00:00Z");
    expect([calendarDays(early, endsAt, "Australia/Perth"), calendarDays(early, endsAt, TZ)]).toEqual([4, 3]);
    expect(whatIsDue(facts({ ...state, now: early })).kind).not.toBe("ready_to_close");
    expect(whatIsDue(facts({ ...state, now: new Date("2027-04-01T16:00:00Z") }))).toEqual({ kind: "ready_to_close" });
    // A week that outlasts the trial does not keep the founder from hearing of it.
    const lastDay = new Date("2027-04-04T00:11:00Z");
    expect(whatIsDue(facts({ ...state, now: lastDay, finalWeekUntil: day(100) }))).toEqual({ kind: "ready_to_close" });
  });

  it("restarts the clock on feedback", () => {
    expect(whatIsDue(facts({ now: day(14), lastFeedbackAt: day(10) }))).toEqual({ kind: "nothing" });
    expect(whatIsDue(facts({ now: day(17), lastFeedbackAt: day(10) }))).toMatchObject({ step: "weekly" });
  });

  it("drops the extra week when feedback arrives in it", () => {
    const mailed = new Map([[feedbackKey(START, "final_week"), day(28)]]);
    const state = { now: day(30), mailed, finalWeekUntil: day(35) };
    expect(whatIsDue(facts(state)).kind).not.toBe("back_in_touch");
    expect(whatIsDue(facts({ ...state, lastFeedbackAt: day(29) }))).toEqual({ kind: "back_in_touch" });
  });

  it("counts the two further weeks from when the reminder really went", () => {
    const mailed = new Map([[feedbackKey(START, "reminder"), day(22)]]);
    expect(whatIsDue(facts({ now: day(29), mailed, lastMailAt: day(22) }))).toMatchObject({
      step: "weekly_after_reminder",
    });
    expect(whatIsDue(facts({ now: day(36), mailed, lastMailAt: day(29) }))).toMatchObject({ step: "final_week" });
  });

  it("never asks for feedback at a weekend or the day after another email", () => {
    expect(whatIsDue(facts({ now: day(12) }))).toEqual({ kind: "nothing" }); // Saturday
    expect(whatIsDue(facts({ now: day(11), lastMailAt: day(10) }))).toEqual({ kind: "nothing" });
    expect(whatIsDue(facts({ now: day(11) }))).toMatchObject({ step: "weekly" });
  });

  it("does not start an extra week that would run into the 15-day notice", () => {
    const mailed = new Map([[feedbackKey(START, "reminder"), day(50)]]);
    expect(whatIsDue(facts({ now: day(67), mailed }))).toMatchObject({ step: "final_week" });
    // The founder is asked to decide instead, once, and it stands until they hear from them.
    expect(whatIsDue(facts({ now: day(70), mailed }))).toEqual({ kind: "ready_to_close" });
    expect(whatIsDue(facts({ now: day(71), mailed, readyToCloseAt: day(70) }))).toEqual({ kind: "nothing" });
    expect(whatIsDue(facts({ now: day(72), mailed, readyToCloseAt: day(70), lastFeedbackAt: day(71) }))).toEqual({
      kind: "back_in_touch",
    });
  });

  it("asks for a decision whenever the reminder went, even on a notice's own day", () => {
    for (const reminded of [70, 72, 73, 75, 76, 80, 86]) {
      const since = day(reminded - 14);
      const mailed = new Map([[feedbackKey(since, "reminder"), day(reminded)]]);
      const asked = [...Array(90 - reminded).keys()].some(
        (n) => whatIsDue(facts({ now: day(reminded + n), lastFeedbackAt: since, mailed })).kind === "ready_to_close",
      );
      expect([reminded, asked]).toEqual([reminded, true]);
    }
    // Marking it does not cost them that day's notice.
    const mailed = new Map([[feedbackKey(day(61), "reminder"), day(73)]]);
    const state = { now: day(87), lastFeedbackAt: day(61), mailed };
    expect(whatIsDue(facts(state)).kind).toBe("ready_to_close");
    expect(whatIsDue(facts({ ...state, readyToCloseAt: day(87) }))).toMatchObject({ notice: 3 });
  });

  it("tells the founder near the end, but gives every business its two weeks from the reminder", () => {
    for (let quietFrom = 45; quietFrom < 76; quietFrom++) {
      const reminded = quietFrom + 14;
      const mailed = new Map([[feedbackKey(day(quietFrom), "reminder"), day(reminded)]]);
      for (let n = reminded; n < 90; n++) {
        const state = facts({ now: day(n), lastFeedbackAt: day(quietFrom), mailed });
        expect([quietFrom, n, hadTheirTime(state)]).toEqual([quietFrom, n, n - reminded >= 14]);
      }
    }
  });

  it("reminds a business once in every extra week, whatever weekday it starts and whatever is left of the trial", () => {
    // Staff may start one with 11 days left, when its last days meet the end notices.
    for (let starts = 28; starts <= 79; starts++) {
      const finalWeekUntil = finalWeekEnd(day(starts));
      const mailed = new Map(
        ([15, 10, 5] as const).filter((d) => 90 - d < starts).map((d) => [endNoticeKey(END, d), day(90 - d)]),
      );
      const went: Array<{ kind: string; left: number; weekend: boolean }> = [];
      for (let n = starts; n <= starts + 7; n++) {
        const due = whatIsDue(facts({ now: day(n), finalWeekUntil, mailed }));
        if (due.kind !== "end_notice" && due.kind !== "feedback") continue;
        mailed.set(due.key, day(n));
        went.push({ kind: due.kind, left: starts + 7 - n, weekend: [5, 6].includes(n % 7) });
      }
      const nudges = went.filter((w) => w.kind === "feedback");
      expect([starts, nudges.length]).toEqual([starts, 1]);
      expect([starts, nudges[0].left >= 3 && nudges[0].left <= 6, nudges[0].weekend]).toEqual([starts, true, false]);
      // It cost them no end notice.
      expect([starts, went.length - 1]).toEqual([starts, [15, 10, 5].filter((d) => 90 - d >= starts && 90 - d <= starts + 7).length]);
    }
  });

  it("still reminds them later in the week when the planned day was missed", () => {
    // The week ends on a Friday, so the plan is Tuesday.
    const finalWeekUntil = day(39);
    expect(whatIsDue(facts({ now: day(35), finalWeekUntil }))).toEqual({ kind: "nothing" });
    for (const n of [36, 37, 38]) expect(whatIsDue(facts({ now: day(n), finalWeekUntil }))).toMatchObject({ step: "final_nudge" });
    expect(whatIsDue(facts({ now: day(39), finalWeekUntil }))).toEqual({ kind: "nothing" });
  });

  it("goes no further on a reminder we cannot say arrived", () => {
    const key = feedbackKey(START, "reminder");
    const state = { mailed: new Map([[key, day(22)]]), uncertain: new Set([key]) };
    expect(whatIsDue(facts({ ...state, now: day(29) }))).toEqual({ kind: "nothing" });
    expect(whatIsDue(facts({ ...state, now: day(36) }))).toEqual({ kind: "nothing" });
    expect(whatIsDue(facts({ ...state, now: day(70) })).kind).not.toBe("ready_to_close");
  });

  it("tells the founder three days before the end, whatever became of the reminder", () => {
    const key = feedbackKey(day(60), "reminder");
    const quiet = { lastFeedbackAt: day(60) };
    for (const reminder of [{}, { mailed: new Map([[key, day(84)]]), uncertain: new Set([key]) }]) {
      expect(whatIsDue(facts({ ...quiet, ...reminder, now: day(86) })).kind).not.toBe("ready_to_close");
      expect(whatIsDue(facts({ ...quiet, ...reminder, now: day(87) })).kind).toBe("ready_to_close");
      // Told is not due to be closed.
      expect(hadTheirTime(facts({ ...quiet, ...reminder, now: day(87) }))).toBe(false);
    }
    // Not about one that answered within two weeks.
    expect(whatIsDue(facts({ lastFeedbackAt: day(74), now: day(87) })).kind).toBe("end_notice");
  });

  it("does not repeat a notice when only the time of day it ends has changed", () => {
    const mailed = new Map([[endNoticeKey(END, 15), day(75)]]);
    const endsAt = new Date(END.getTime() + 60 * 60 * 1000);
    expect(whatIsDue(facts({ now: day(75), mailed, endsAt, feedbackPaused: true }))).toEqual({ kind: "nothing" });
  });

  it("says nothing once the trial has ended", () => {
    expect(whatIsDue(facts({ now: day(91) }))).toEqual({ kind: "nothing" });
  });

  it("still works for a business record with an unknown timezone", () => {
    expect(whatIsDue(facts({ now: day(75), timezone: "Nowhere/Here" }))).toMatchObject({ notice: 15 });
  });
});
