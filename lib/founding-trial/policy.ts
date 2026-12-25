/**
 * Founding Trial programme: which one message, if any, a business is due today.
 *
 * Founder ruling 23/12/2026: a 90-day trial tells the business it is ending at
 * 15, 10, 5, 3 and 2 days and once more as a last chance; feedback is asked for
 * weekly; two weeks of silence brings a reminder that feedback is part of the
 * trial; two more weeks brings one extra week, or the trial is shut down.
 *
 * Pure: no database, no clock, no email. The runner (programme.ts) supplies the
 * facts and carries out the answer, and the simulation drives this same code.
 *
 * Rules the simulation added to the literal ruling:
 *  - One email per business per day. An end-of-trial notice always wins. A
 *    decision that falls due that day is marked as well, not put off.
 *  - Days are counted on the business's own calendar, so "2 days" means what a
 *    person means by it, and "last chance" always arrives the day before.
 *  - A step counts only once its email was accepted for delivery. A business is
 *    never moved toward closing by a message it was not sent.
 *  - Feedback emails wait for a weekday and leave two days after any other email.
 *  - Nobody is asked to earn an extra week when the trial is about to end anyway.
 *    The founder is told instead, at the latest three days before the end, so a
 *    silent trial never just runs out unseen. Told is not the same as due to be
 *    closed: that still takes two weeks from the reminder (hadTheirTime).
 *  - A reminder we cannot say arrived leads no further. The founder sees it on the
 *    page, and is told three days before the end.
 *  - Nothing here closes a trial. It marks it ready and the founder decides.
 */

export const END_NOTICE_DAYS = [15, 10, 5, 3, 2, 1] as const;
export type EndNoticeDay = (typeof END_NOTICE_DAYS)[number];

export const WEEKLY_AFTER_DAYS = 7;
export const REMINDER_AFTER_DAYS = 14;
/** Counted from the reminder actually going out, not from the calendar. */
export const FINAL_WEEK_AFTER_REMINDER_DAYS = 14;
export const FINAL_WEEK_DAYS = 7;
/** The nudge goes with this many days left, or sooner when no later day can carry it. */
export const FINAL_NUDGE_DAYS_LEFT = 3;
/** Days clear between any email and the next feedback email. */
export const FEEDBACK_EMAIL_GAP_DAYS = 2;
/** With this many days or fewer left, only end-of-trial notices go. */
export const NO_FEEDBACK_EMAIL_DAYS_LEFT = 3;
/** Staff may give an extra week down to here, so that it is over before those last days. */
export const LAST_EXTRA_WEEK_DAYS_LEFT = FINAL_WEEK_DAYS + NO_FEEDBACK_EMAIL_DAYS_LEFT + 1;
/** No extra week starts unless it can finish before the 15-day notice. */
export const NO_FINAL_WEEK_DAYS_LEFT = 15 + FINAL_WEEK_DAYS;

const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_TIMEZONE = "Australia/Brisbane";

const formatters = new Map<string, Intl.DateTimeFormat>();

function dayFormatter(timezone: string): Intl.DateTimeFormat {
  const known = formatters.get(timezone);
  if (known) return known;
  const options = { year: "numeric", month: "numeric", day: "numeric" } as const;
  let made: Intl.DateTimeFormat;
  try {
    made = new Intl.DateTimeFormat("en-AU", { ...options, timeZone: timezone });
  } catch {
    // A business record with an unknown timezone still gets its notices.
    made = new Intl.DateTimeFormat("en-AU", { ...options, timeZone: DEFAULT_TIMEZONE });
  }
  formatters.set(timezone, made);
  return made;
}

/** The calendar day in the business's timezone, as a count of days. */
export function localDay(at: Date, timezone: string): number {
  const part: Record<string, number> = {};
  for (const p of dayFormatter(timezone).formatToParts(at)) part[p.type] = Number(p.value);
  return Date.UTC(part.year, part.month - 1, part.day) / DAY_MS;
}

/** Calendar days from `from` to `to`, as the business would count them. */
export function calendarDays(from: Date, to: Date, timezone: string): number {
  return localDay(to, timezone) - localDay(from, timezone);
}

/** 0 is Sunday. Day 0 is 1 January 1970, a Thursday. */
const isWeekendDay = (day: number) => [0, 6].includes((day + 4) % 7);

const isWeekend = (at: Date, timezone: string) => isWeekendDay(localDay(at, timezone));

export interface TrialFacts {
  now: Date;
  timezone: string;
  startedAt: Date;
  endsAt: Date;
  lastFeedbackAt: Date | null;
  silenceResetAt: Date | null;
  feedbackPaused: boolean;
  /** The business turned these emails off: it gets none, and is never moved toward closing. */
  emailsStopped: boolean;
  finalWeekUntil: Date | null;
  readyToCloseAt: Date | null;
  /** Message key to when it went, for messages sent or possibly sent. */
  mailed: ReadonlyMap<string, Date>;
  /** Of those, the ones we cannot say arrived. */
  uncertain: ReadonlySet<string>;
  /** The latest email that arrived, or may have, whatever it was. */
  lastMailAt: Date | null;
}

export type FeedbackStep = "weekly" | "reminder" | "weekly_after_reminder" | "final_week" | "final_nudge";

export type Due =
  | { kind: "end_notice"; key: string; notice: EndNoticeDay; daysLeft: number }
  | { kind: "feedback"; key: string; step: FeedbackStep; silentDays: number }
  /** The business answered during its extra week: forget the extra week. */
  | { kind: "back_in_touch" }
  | { kind: "ready_to_close" }
  | { kind: "nothing" };

const NOTHING: Due = { kind: "nothing" };

/** Silence runs from the latest of the start, the last feedback and a reset. */
export function silentSince(
  facts: Pick<TrialFacts, "startedAt" | "lastFeedbackAt" | "silenceResetAt">,
): Date {
  return new Date(
    Math.max(
      facts.startedAt.getTime(),
      facts.lastFeedbackAt?.getTime() ?? 0,
      facts.silenceResetAt?.getTime() ?? 0,
    ),
  );
}

/** Holds the exact end, so that which day that was can be asked of any time zone later. */
export const endNoticeKey = (endsAt: Date, notice: EndNoticeDay) => `end:${endsAt.toISOString()}:${notice}`;

/**
 * Which end notice a key is for, if it was about the day the trial ends now. Both
 * days are read on the business's calendar as it is today, so a change of time on
 * that day, or of time zone, does not repeat a notice, and a new day is told anew.
 */
export function endNoticeOf(key: string, endsAt: Date, timezone: string): number | null {
  const [, at, notice] = /^end:(.+Z):(\d+)$/.exec(key) ?? [];
  return at && localDay(new Date(at), timezone) === localDay(endsAt, timezone) ? Number(notice) : null;
}

export function feedbackKey(since: Date, step: FeedbackStep, finalWeekUntil?: Date | null): string {
  // Tied to the week it is about.
  const suffix = step === "final_nudge" && finalWeekUntil ? `:${finalWeekUntil.toISOString()}` : "";
  return `feedback:${since.toISOString()}:${step}${suffix}`;
}

function endNoticeDue(facts: TrialFacts): Due | null {
  const daysLeft = calendarDays(facts.now, facts.endsAt, facts.timezone);
  // The tightest notice this many days falls under. A missed run is caught up
  // by the next one, with the true number of days left in the email.
  const notice = [...END_NOTICE_DAYS].reverse().find((d) => d >= daysLeft);
  if (!notice) return null;
  // A later notice counts too: a move to a zone further west can add a day.
  const had = [...facts.mailed.keys()].some(
    (key) => (endNoticeOf(key, facts.endsAt, facts.timezone) ?? Infinity) <= notice,
  );
  return had ? null : { kind: "end_notice", key: endNoticeKey(facts.endsAt, notice), notice, daysLeft };
}

/**
 * Whether a silent business has had all the time it was promised: two weeks from
 * the first request that we know arrived, and its extra week if it was given one.
 * Staff may give that week after a reminder we cannot confirm, so the week being
 * over does not by itself mean they were ever asked.
 */
export function hadTheirTime(
  facts: Pick<
    TrialFacts,
    "now" | "timezone" | "startedAt" | "lastFeedbackAt" | "silenceResetAt" | "finalWeekUntil" | "mailed" | "uncertain"
  >,
): boolean {
  const { now, timezone, finalWeekUntil } = facts;
  if (finalWeekUntil && now.getTime() < finalWeekUntil.getTime()) return false;
  const since = silentSince(facts);
  const asked = [
    feedbackKey(since, "reminder"),
    ...(finalWeekUntil ? [feedbackKey(since, "final_week"), feedbackKey(since, "final_nudge", finalWeekUntil)] : []),
  ];
  return asked.some((key) => {
    const at = facts.uncertain.has(key) ? undefined : facts.mailed.get(key);
    return !!at && calendarDays(at, now, timezone) >= FINAL_WEEK_AFTER_REMINDER_DAYS;
  });
}

/**
 * Whether today is the day for the extra week's one reminder: three days before
 * the week ends, or the last day before that which is neither a weekend nor taken
 * by an end-of-trial notice. If that is missed, any later day will do.
 */
function nudgeDue(facts: TrialFacts, weekEnds: Date): boolean {
  const { now, timezone } = facts;
  const today = localDay(now, timezone);
  const planned = localDay(weekEnds, timezone) - FINAL_NUDGE_DAYS_LEFT;
  const trialEnds = localDay(facts.endsAt, timezone);
  const taken = (day: number) =>
    isWeekendDay(day) || END_NOTICE_DAYS.some((notice) => trialEnds - day === notice);
  for (let day = today + 1; day <= planned; day++) if (!taken(day)) return false;
  return true;
}

/** The founder is to be told: silent, and out of steps or of time. */
function decisionDue(facts: TrialFacts, since: Date, daysLeft: number): boolean {
  if (facts.feedbackPaused || facts.readyToCloseAt) return false;
  // Theirs until it is over, though a move further east can bring the last days
  // forward into it. The day before the end waits for nothing.
  if (facts.finalWeekUntil && facts.now < facts.finalWeekUntil && daysLeft > 1) return false;
  // No reminder goes this late. After two full weeks of silence the founder
  // rings, even if theirs never arrived.
  if (daysLeft <= NO_FEEDBACK_EMAIL_DAYS_LEFT) {
    return calendarDays(since, facts.now, facts.timezone) > REMINDER_AFTER_DAYS;
  }
  return (!!facts.finalWeekUntil || daysLeft <= NO_FINAL_WEEK_DAYS_LEFT) && hadTheirTime(facts);
}

/**
 * "back_in_touch" and "ready_to_close" only change what is on record, and may
 * fall on the day of an email: the runner saves them, then asks again.
 */
export function whatIsDue(facts: TrialFacts): Due {
  const { now, timezone, mailed } = facts;
  if (facts.endsAt.getTime() <= now.getTime()) return NOTHING;

  const since = silentSince(facts);
  // Heard from since the extra week began, or since the founder was asked to decide.
  const movingSince = Math.min(
    facts.readyToCloseAt?.getTime() ?? Infinity,
    facts.finalWeekUntil ? facts.finalWeekUntil.getTime() - FINAL_WEEK_DAYS * DAY_MS : Infinity,
  );
  if (Number.isFinite(movingSince) && since.getTime() > movingSince) return { kind: "back_in_touch" };

  if (facts.emailsStopped) return NOTHING;

  const daysLeft = calendarDays(now, facts.endsAt, timezone);
  if (decisionDue(facts, since, daysLeft)) return { kind: "ready_to_close" };

  const endNotice = endNoticeDue(facts);
  if (endNotice) return endNotice;

  if (facts.feedbackPaused || facts.readyToCloseAt) return NOTHING;
  if (daysLeft <= NO_FEEDBACK_EMAIL_DAYS_LEFT) return NOTHING;

  const silentDays = calendarDays(since, now, timezone);
  const step = (name: FeedbackStep, key = feedbackKey(since, name)): Due =>
    mailed.has(key) ? NOTHING : { kind: "feedback", key, step: name, silentDays };

  if (facts.finalWeekUntil) {
    // Its text says when the week ends, so it is no use once it has.
    if (isWeekend(now, timezone) || now >= facts.finalWeekUntil) return NOTHING;
    return nudgeDue(facts, facts.finalWeekUntil)
      ? step("final_nudge", feedbackKey(since, "final_nudge", facts.finalWeekUntil))
      : NOTHING;
  }

  const reminderKey = feedbackKey(since, "reminder");
  const remindedAt = mailed.get(reminderKey);
  if (silentDays < WEEKLY_AFTER_DAYS || isWeekend(now, timezone)) return NOTHING;
  if (
    facts.lastMailAt &&
    calendarDays(facts.lastMailAt, now, timezone) < FEEDBACK_EMAIL_GAP_DAYS
  ) {
    return NOTHING;
  }

  if (silentDays < REMINDER_AFTER_DAYS) return step("weekly");
  if (!remindedAt) return step("reminder");
  if (facts.uncertain.has(reminderKey)) return NOTHING;
  if (hadTheirTime(facts)) return step("final_week");
  return calendarDays(remindedAt, now, timezone) >= WEEKLY_AFTER_DAYS ? step("weekly_after_reminder") : NOTHING;
}

/** When an extra week that starts now runs out. */
export function finalWeekEnd(now: Date): Date {
  return new Date(now.getTime() + FINAL_WEEK_DAYS * DAY_MS);
}
