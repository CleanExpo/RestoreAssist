import type { PrismaClient } from "@prisma/client";
import { COMPLIMENTARY_PRICE_ID, FOUNDING_TRIAL_GRANTED_EVENT } from "@/lib/billing/complimentary";
import { UNUSED_TEXT } from "./answers";
import { REMINDER_AFTER_DAYS, calendarDays, feedbackKey } from "./policy";
import {
  SAYS_SOMETHING,
  awaitingDecision,
  finalWeekUntilOf,
  hasSubscribed,
  onTrial,
  silentSinceOf,
  trialRecords,
  type TrialRecord,
} from "./records";

/** What the founder sees: every trial business, worst first. */

export type CohortState =
  | "decide"
  | "email_problem"
  | "extra_week"
  | "quiet"
  | "on_track"
  | "subscribed"
  | "ended"
  | "closed";

const ORDER: CohortState[] = [
  "decide", "email_problem", "extra_week", "quiet", "on_track", "subscribed", "ended", "closed",
];

export interface CohortRow {
  organizationId: string;
  businessName: string;
  ownerName: string | null;
  ownerEmail: string;
  phone: string | null;
  state: CohortState;
  stateText: string;
  daysLeft: number;
  endsAt: string | null;
  lastFeedbackAt: string | null;
  feedbackPaused: boolean;
  jobs: number;
  emailsSent: number;
  feedback: Array<{
    id: string;
    at: string;
    rating: number | null;
    unused: boolean;
    text: string | null;
    /** null: nothing to file. */
    ticket: { url: string | null; identifier: string | null; error: string | null } | null;
  }>;
}

export interface Cohort {
  trials: CohortRow[];
  /** Holding the trial from before this programme; emails have not started. */
  notStarted: Array<{ organizationId: string; businessName: string; endsAt: string }>;
}

function stateOf(record: TrialRecord, now: Date): [CohortState, string] {
  const { row, history } = record;
  const { owner, timezone } = row.organization;
  if (row.closedAt) return ["closed", "Closed by you"];
  if (hasSubscribed(owner)) return ["subscribed", "Subscribed"];
  if (!onTrial(owner, now)) return ["ended", "Trial ended without subscribing"];
  const since = silentSinceOf(record);
  const silent = calendarDays(since, now, timezone);
  if (awaitingDecision(record, now)) {
    // Silent is not the same as gone: a firm running jobs is a likely customer.
    const advice = record.jobs
      ? `They have set up ${record.jobs} job${record.jobs === 1 ? "" : "s"}, so ring before you close it`
      : "They have not set up a job";
    return ["decide", `No feedback for ${silent} days and the extra week is over. ${advice}`];
  }
  if (history.uncertain.has(feedbackKey(since, "final_week"))) {
    return ["email_problem", `No feedback for ${silent} days, and we cannot confirm our emails arrive. Try calling`];
  }
  if (history.lastRefused) {
    return ["email_problem", "Our last email to them was refused. Check the address or call"];
  }
  const finalWeekUntil = finalWeekUntilOf(record);
  if (finalWeekUntil && silent >= REMINDER_AFTER_DAYS) {
    const left = Math.max(0, calendarDays(now, finalWeekUntil, timezone));
    return ["extra_week", `In the extra week, ${left} day${left === 1 ? "" : "s"} to go`];
  }
  if (row.feedbackPausedAt) return ["on_track", "Feedback emails paused by you"];
  if (silent >= REMINDER_AFTER_DAYS) return ["quiet", `No feedback for ${silent} days`];
  return [
    "on_track",
    record.lastFeedbackAt
      ? silent === 0 ? "Gave feedback today" : `Gave feedback ${silent} day${silent === 1 ? "" : "s"} ago`
      : "No feedback asked for yet",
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

  const [feedback, free] = await Promise.all([
    records.length
      ? db.feedback.findMany({
          where: {
            ...SAYS_SOMETHING,
            createdAt: { gte: new Date(Math.min(...records.map((r) => r.row.startedAt.getTime()))) },
            organizationId: { in: records.map((r) => r.row.organizationId) },
          },
          orderBy: { createdAt: "desc" },
          take: 500,
          select: {
            id: true,
            createdAt: true,
            rating: true,
            whatDoing: true,
            whatHappened: true,
            organizationId: true,
            planningTicket: {
              select: { linearUrl: true, linearIdentifier: true, filedAt: true, lastError: true },
            },
          },
        })
      : [],
    db.organization.findMany({
      where: {
        foundingTrial: null,
        owner: {
          subscriptionStatus: "TRIAL",
          subscriptionId: null,
          trialEndsAt: { gt: now },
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
        owner: { select: { trialEndsAt: true } },
      },
      orderBy: { createdAt: "asc" },
      take: 100,
    }),
  ]);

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
      state,
      stateText,
      daysLeft: endsAt ? Math.max(0, calendarDays(now, endsAt, organization.timezone)) : 0,
      endsAt: endsAt?.toISOString() ?? null,
      lastFeedbackAt: record.lastFeedbackAt?.toISOString() ?? null,
      feedbackPaused: !!row.feedbackPausedAt,
      jobs: record.jobs,
      emailsSent: record.history.mailed.size,
      feedback: feedback
        .filter((f) => f.createdAt >= row.startedAt && f.organizationId === row.organizationId)
        .slice(0, 5)
        .map((f) => ({
          id: f.id,
          at: f.createdAt.toISOString(),
          rating: f.rating,
          unused: f.whatDoing === UNUSED_TEXT,
          text: [f.whatDoing === UNUSED_TEXT ? null : f.whatDoing, f.whatHappened].filter(Boolean).join("\n") || null,
          ticket: f.planningTicket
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
    notStarted: free.map((o) => ({
      organizationId: o.id,
      businessName: o.tradingName || o.name,
      endsAt: o.owner.trialEndsAt!.toISOString(),
    })),
  };
}
