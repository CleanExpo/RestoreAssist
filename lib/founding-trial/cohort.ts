import { Prisma, type PrismaClient } from "@prisma/client";
import { COMPLIMENTARY_PRICE_ID, FOUNDING_TRIAL_GRANTED_EVENT } from "@/lib/billing/complimentary";
import { UNUSED_TEXT } from "./answers";
import { REMINDER_AFTER_DAYS, calendarDays } from "./policy";
import {
  HEARD_IN_TRIAL,
  awaitingDecision,
  canReopen,
  endingInSilence,
  finalWeekUntilOf,
  founderIsOwed,
  grantIsFor,
  hasSubscribed,
  lastChanceInDoubt,
  mayGiveExtraWeek,
  onTrial,
  silentSinceOf,
  stuckOnUnconfirmedMail,
  trialIsOver,
  trialRecords,
  type TrialRecord,
} from "./records";

/** What the founder sees: every trial business, worst first. */

/** Pieces of feedback shown for each business. */
const SHOWN = 5;

export type CohortState =
  | "decide"
  /** Silent, and running out before it has had its full time to answer. */
  | "ending"
  | "email_problem"
  | "emails_off"
  | "extra_week"
  | "quiet"
  | "on_track"
  | "subscribed"
  | "ended"
  | "closed";

const ORDER: CohortState[] = [
  "decide", "ending", "email_problem", "emails_off", "extra_week", "quiet", "on_track", "subscribed", "ended", "closed",
];

export interface CohortRow {
  organizationId: string;
  businessName: string;
  ownerName: string | null;
  ownerEmail: string;
  phone: string | null;
  timezone: string;
  /** Sent back with every button, see StaffView. */
  updatedAt: string;
  /** Which trial this is, sent back with feedback typed in for them. */
  startedAt: string;
  state: CohortState;
  stateText: string;
  daysLeft: number;
  endsAt: string | null;
  lastFeedbackAt: string | null;
  feedbackPaused: boolean;
  /** They turned our emails off, whatever state the trial is in. */
  emailsOff: boolean;
  mayGiveExtraWeek: boolean;
  canClose: boolean;
  canReopen: boolean;
  /** It waits on the founder, who has not been emailed about it yet. */
  founderOwed: boolean;
  /** Their last-chance email may not have reached them. */
  lastChanceInDoubt: boolean;
  jobs: number;
  emailsSent: number;
  feedback: Array<{
    id: string;
    at: string;
    rating: number | null;
    unused: boolean;
    /** From someone with another business too, who did not say which it is about. */
    unnamed: boolean;
    text: string | null;
    /** null: nothing to file. */
    ticket: { url: string | null; identifier: string | null; error: string | null } | null;
  }>;
}

/** What became of the email that tells a business its trial is closed. */
export type ClosedEmail = "sent" | "failed" | "unconfirmed" | "emails_off" | "reopened" | "subscribed" | "changed";

export interface Cohort {
  trials: CohortRow[];
  /** Holding the trial from before this programme; emails have not started. */
  notStarted: Array<{ organizationId: string; businessName: string; endsAt: string; timezone: string }>;
}

function stateOf(record: TrialRecord, now: Date): [CohortState, string] {
  const { row, history } = record;
  const { owner, timezone } = row.organization;
  if (row.closedAt) {
    return ["closed", row.closedPrior ? "Closed by you" : "The trial moved to another of their businesses"];
  }
  if (hasSubscribed(owner)) return ["subscribed", "Subscribed"];
  if (!onTrial(owner, now)) {
    return [
      "ended",
      `Trial ended without subscribing${trialIsOver(owner, now) ? ". Any free add-ons stay on until you close it" : ""}`,
    ];
  }
  if (row.emailsStoppedAt) {
    return ["emails_off", "They turned these emails off. Ring them for feedback, and before the trial ends"];
  }
  const since = silentSinceOf(record);
  const silent = calendarDays(since, now, timezone);
  const doubt = lastChanceInDoubt(record);
  const jobs = record.jobs
    ? `They have set up ${record.jobs} job${record.jobs === 1 ? "" : "s"}`
    : "They have not set up a job";
  if (endingInSilence(record, now)) {
    return [
      "ending",
      `No feedback for ${silent} days, and the trial is about to end. They have not had two full weeks to answer a reminder. ${jobs}. ${doubt ? "Our last-chance email may not have reached them, so ring them today" : "Ring them, or let it end by itself"}`,
    ];
  }
  if (awaitingDecision(record, now)) {
    // Silent is not the same as gone: a firm running jobs is a likely customer.
    const advice = `${jobs}${record.jobs ? ", so ring before you close it" : ""}${doubt ? ". Our last-chance email may not have reached them" : ""}`;
    const why = row.feedbackPausedAt
      ? "their time to answer is over. You paused their feedback emails, so close it or let it end by itself"
      : finalWeekUntilOf(record)
      ? "the extra week is over"
      : mayGiveExtraWeek(record, now)
        ? "their two weeks to answer our reminder are over. You can still give the extra week, close it or let it end by itself"
        : "there is no time left for an extra week, so close it or let it end by itself";
    return ["decide", `No feedback for ${silent} days and ${why}. ${advice}`];
  }
  if (doubt) {
    return ["email_problem", "Our last-chance email may not have reached them. Ring them before the trial ends"];
  }
  const finalWeekUntil = finalWeekUntilOf(record);
  // Paused once the week is over, it is simply paused: nothing more goes until resumed.
  if (finalWeekUntil && silent >= REMINDER_AFTER_DAYS && (finalWeekUntil > now || !row.feedbackPausedAt)) {
    if (finalWeekUntil <= now) {
      return ["email_problem", `The extra week is over, but we cannot confirm they had two weeks to answer our emails. Ring them`];
    }
    const left = Math.max(0, calendarDays(now, finalWeekUntil, timezone));
    const paused = row.feedbackPausedAt ? ". You paused their feedback emails, so no reminder will go" : "";
    return ["extra_week", `In the extra week, ${left} day${left === 1 ? "" : "s"} to go${paused}`];
  }
  if (stuckOnUnconfirmedMail(record)) {
    return ["email_problem", `No feedback for ${silent} days, and we cannot confirm our emails arrive. Try calling`];
  }
  if (history.lastRefused) {
    return ["email_problem", "Our last email to them was refused. Check the address or call"];
  }
  if (row.feedbackPausedAt) return ["on_track", "Feedback emails paused by you"];
  if (silent >= REMINDER_AFTER_DAYS) return ["quiet", `No feedback for ${silent} days`];
  // Not the silence count, which also starts again when they or we reset it.
  const heard = record.lastFeedbackAt ? calendarDays(record.lastFeedbackAt, now, timezone) : 0;
  return [
    "on_track",
    record.lastFeedbackAt
      ? heard === 0 ? "Gave feedback today" : `Gave feedback ${heard} day${heard === 1 ? "" : "s"} ago`
      : "No feedback yet",
  ];
}

export async function cohort(db: PrismaClient, now: Date): Promise<Cohort> {
  const records: TrialRecord[] = [];
  let after: string | undefined;
  for (;;) {
    const page = await trialRecords(db, { openOnly: false, after, take: 200 });
    records.push(...page);
    if (page.length < 200) break;
    after = page[page.length - 1].row.id;
  }

  const [shown, free] = await Promise.all([
    // Each business's own latest five, so a busy one cannot crowd out the rest.
    records.length
      ? db.$queryRaw<Array<{ enrolmentId: string; id: string }>>(Prisma.sql`
          SELECT e."id" AS "enrolmentId", latest."id"
          FROM "FoundingTrialEnrolment" e
          CROSS JOIN LATERAL (
            SELECT f."id" FROM "Feedback" f WHERE ${HEARD_IN_TRIAL} ORDER BY f."createdAt" DESC LIMIT ${SHOWN}
          ) latest`)
      : [],
    db.organization.findMany({
      where: {
        foundingTrial: null,
        owner: {
          subscriptionStatus: "TRIAL",
          subscriptionId: null,
          trialEndsAt: { gt: now },
          ownedOrganizations: { none: { foundingTrial: { is: { closedAt: null } } } },
          // The same two signs as ownerHasFoundingTrial: a business paying for
          // every add-on has no free row, only the grant's event.
          OR: [
            {
              ownedWorkspaces: {
                some: {
                  featureEntitlements: { some: { stripePriceId: COMPLIMENTARY_PRICE_ID, active: true } },
                },
              },
            },
            { subscriptionEvents: { some: { eventType: FOUNDING_TRIAL_GRANTED_EVENT } } },
          ],
        },
      },
      select: {
        id: true,
        name: true,
        tradingName: true,
        timezone: true,
        owner: {
          select: {
            trialEndsAt: true,
            subscriptionEvents: {
              where: { eventType: FOUNDING_TRIAL_GRANTED_EVENT },
              orderBy: { createdAt: "desc" },
              take: 1,
              select: { payload: true },
            },
          },
        },
      },
      orderBy: { createdAt: "asc" },
      take: 1000,
    }),
  ]);
  const feedback = shown.length
    ? await db.feedback.findMany({
        where: { id: { in: shown.map((s) => s.id) } },
        orderBy: { createdAt: "desc" },
        take: shown.length,
        select: {
          id: true,
          createdAt: true,
          rating: true,
          whatDoing: true,
          whatHappened: true,
          organizationId: true,
          planningTicket: {
            select: { toFile: true, linearUrl: true, linearIdentifier: true, filedAt: true, lastError: true },
          },
        },
      })
    : [];
  const shownFor = new Map<string, Set<string>>();
  for (const s of shown) shownFor.set(s.enrolmentId, (shownFor.get(s.enrolmentId) ?? new Set()).add(s.id));

  const trials = records.map((record): CohortRow => {
    const { row } = record;
    const { organization } = row;
    const [state, stateText] = stateOf(record, now);
    const endsAt = organization.owner.trialEndsAt;
    return {
      organizationId: row.organizationId,
      businessName: record.businessName,
      ownerName: organization.owner.name,
      ownerEmail: organization.owner.email,
      phone: organization.phone || organization.owner.phone,
      timezone: organization.timezone,
      updatedAt: row.updatedAt.toISOString(),
      startedAt: row.startedAt.toISOString(),
      state,
      stateText,
      daysLeft: endsAt ? Math.max(0, calendarDays(now, endsAt, organization.timezone)) : 0,
      endsAt: endsAt?.toISOString() ?? null,
      lastFeedbackAt: record.lastFeedbackAt?.toISOString() ?? null,
      feedbackPaused: !!row.feedbackPausedAt,
      emailsOff: !!row.emailsStoppedAt,
      mayGiveExtraWeek: mayGiveExtraWeek(record, now),
      canClose: !row.closedAt && (onTrial(organization.owner, now) || trialIsOver(organization.owner, now)),
      canReopen: canReopen(row),
      founderOwed: founderIsOwed(record, now),
      lastChanceInDoubt: lastChanceInDoubt(record),
      jobs: record.jobs,
      // In this trial: an earlier one of theirs has its emails on the same record.
      emailsSent: [...record.history.mailed].filter(
        ([key, at]) => at >= row.startedAt && !record.history.uncertain.has(key),
      ).length,
      feedback: feedback
        .filter((f) => shownFor.get(row.id)?.has(f.id))
        .map((f) => ({
          id: f.id,
          at: f.createdAt.toISOString(),
          rating: f.rating,
          unused: f.whatDoing === UNUSED_TEXT,
          unnamed: !f.organizationId,
          text: [f.whatDoing === UNUSED_TEXT ? null : f.whatDoing, f.whatHappened].filter(Boolean).join("\n") || null,
          ticket: f.planningTicket?.toFile
            ? {
                url: f.planningTicket.linearUrl,
                identifier: f.planningTicket.linearIdentifier,
                error: f.planningTicket.filedAt ? null : f.planningTicket.lastError,
              }
            : null,
        })),
    };
  });
  trials.sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || a.daysLeft - b.daysLeft);

  return {
    trials,
    notStarted: free.filter((o) => grantIsFor(o.owner.subscriptionEvents[0]?.payload, o.id)).map((o) => ({
      organizationId: o.id,
      businessName: o.tradingName || o.name,
      endsAt: o.owner.trialEndsAt!.toISOString(),
      timezone: o.timezone,
    })),
  };
}
