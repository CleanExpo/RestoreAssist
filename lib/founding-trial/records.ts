import type { Prisma, PrismaClient, SubscriptionStatus } from "@prisma/client";
import { reportError } from "@/lib/observability";
import { mailHistory, mailKind, type LedgerRow, type MailHistory } from "./delivery";
import {
  REMINDER_AFTER_DAYS,
  calendarDays,
  feedbackKey,
  finalWeekEnd,
  silentSince,
  type TrialFacts,
} from "./policy";

export type Db = PrismaClient | Prisma.TransactionClient;

/** Feedback that says something: an empty form does not keep a trial alive. */
export const SAYS_SOMETHING = {
  OR: [
    { rating: { not: null } },
    { whatDoing: { not: null, notIn: [""] } },
    { whatHappened: { not: null, notIn: [""] } },
  ],
} satisfies Prisma.FeedbackWhereInput;

const enrolmentSelect = {
  id: true,
  organizationId: true,
  startedAt: true,
  silenceResetAt: true,
  feedbackPausedAt: true,
  finalWeekUntil: true,
  readyToCloseAt: true,
  closedAt: true,
  organization: {
    select: {
      name: true,
      tradingName: true,
      timezone: true,
      phone: true,
      ownerId: true,
      owner: {
        select: {
          id: true,
          name: true,
          email: true,
          phone: true,
          subscriptionStatus: true,
          subscriptionId: true,
          lifetimeAccess: true,
          trialEndsAt: true,
        },
      },
    },
  },
} satisfies Prisma.FoundingTrialEnrolmentSelect;

export type EnrolmentRow = Prisma.FoundingTrialEnrolmentGetPayload<{
  select: typeof enrolmentSelect;
}>;

export interface TrialRecord {
  row: EnrolmentRow;
  businessName: string;
  lastFeedbackAt: Date | null;
  jobs: number;
  history: MailHistory;
}

/** A business still inside its free trial: not paying, not lapsed, not closed. */
export function onTrial(
  owner: {
    subscriptionStatus: SubscriptionStatus | null;
    subscriptionId: string | null;
    lifetimeAccess: boolean | null;
    trialEndsAt: Date | null;
  },
  now: Date,
): boolean {
  return (
    owner.subscriptionStatus === "TRIAL" &&
    !owner.subscriptionId &&
    !owner.lifetimeAccess &&
    !!owner.trialEndsAt &&
    owner.trialEndsAt.getTime() > now.getTime()
  );
}

export function hasSubscribed(owner: {
  subscriptionStatus: SubscriptionStatus | null;
  subscriptionId: string | null;
  lifetimeAccess: boolean | null;
}): boolean {
  return !!owner.subscriptionId || !!owner.lifetimeAccess || owner.subscriptionStatus === "ACTIVE";
}

/**
 * Enrolments with everything the policy needs, a page at a time. Four reads per
 * page whatever its size, so the daily run does not slow down as trials grow.
 */
export async function trialRecords(
  db: Db,
  opts: { openOnly: boolean; after?: string; take: number; organizationId?: string },
): Promise<TrialRecord[]> {
  const rows = await db.foundingTrialEnrolment.findMany({
    where: {
      ...(opts.openOnly ? { closedAt: null } : {}),
      ...(opts.organizationId ? { organizationId: opts.organizationId } : {}),
      ...(opts.after ? { id: { gt: opts.after } } : {}),
    },
    orderBy: { id: "asc" },
    take: opts.take,
    select: enrolmentSelect,
  });
  if (rows.length === 0) return [];

  const orgIds = rows.map((r) => r.organizationId);
  const ownerIds = rows.map((r) => r.organization.ownerId);
  const earliest = new Date(Math.min(...rows.map((r) => r.startedAt.getTime())));
  const fromTheBusiness: Prisma.UserWhereInput = {
    OR: [{ id: { in: ownerIds } }, { organizationId: { in: orgIds } }],
  };
  const [feedback, jobs, ledger] = await Promise.all([
    db.feedback.groupBy({
      by: ["organizationId"],
      where: { createdAt: { gte: earliest }, organizationId: { in: orgIds }, ...SAYS_SOMETHING },
      _max: { createdAt: true },
    }),
    db.inspection.groupBy({
      by: ["userId"],
      where: { createdAt: { gte: earliest }, user: fromTheBusiness },
      _count: { _all: true },
    }),
    db.outboundEmailDelivery.findMany({
      where: { kind: { in: rows.map((r) => mailKind(r.id)) } },
      select: { idempotencyKey: true, kind: true, status: true, updatedAt: true },
      // About 60 messages is the most one business can receive in a trial.
      take: rows.length * 200,
    }),
  ]);

  const seen = [...new Set(jobs.map((g) => g.userId))];
  const people = seen.length
    ? await db.user.findMany({
        where: { id: { in: seen } },
        select: { id: true, organizationId: true },
        take: seen.length,
      })
    : [];
  const orgOf = new Map(people.map((u) => [u.id, u.organizationId]));
  const belongs = (userId: string, row: EnrolmentRow) =>
    orgOf.get(userId) === row.organizationId || userId === row.organization.ownerId;

  const mailByKind = new Map<string, LedgerRow[]>();
  for (const m of ledger) mailByKind.set(m.kind, [...(mailByKind.get(m.kind) ?? []), m]);
  const lastFeedback = new Map(feedback.map((g) => [g.organizationId, g._max.createdAt]));
  const jobsByOrg = groupByBusiness(rows, jobs, belongs);

  return rows.map((row) => {
    const latest = lastFeedback.get(row.organizationId) ?? null;
    return {
      row,
      businessName: row.organization.tradingName || row.organization.name,
      lastFeedbackAt: latest && latest >= row.startedAt ? latest : null,
      jobs: (jobsByOrg.get(row.id) ?? []).reduce((n, g) => n + g._count._all, 0),
      history: mailHistory(row.id, mailByKind.get(mailKind(row.id)) ?? []),
    };
  });
}

function groupByBusiness<T extends { userId: string }>(
  rows: EnrolmentRow[],
  groups: T[],
  belongs: (userId: string, row: EnrolmentRow) => boolean,
): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    out.set(row.id, groups.filter((g) => belongs(g.userId, row)));
  }
  return out;
}

export function factsOf(record: TrialRecord, now: Date): TrialFacts {
  const { row } = record;
  return {
    now,
    timezone: row.organization.timezone,
    startedAt: row.startedAt,
    endsAt: row.organization.owner.trialEndsAt ?? now,
    lastFeedbackAt: record.lastFeedbackAt,
    silenceResetAt: row.silenceResetAt,
    feedbackPaused: !!row.feedbackPausedAt,
    finalWeekUntil: finalWeekUntilOf(record),
    readyToCloseAt: row.readyToCloseAt,
    mailed: record.history.mailed,
    lastMailAt: record.history.lastMailAt,
  };
}

/**
 * When the extra week runs out. A run that died between sending that email and
 * saving the date would otherwise leave the business waiting for ever, so the
 * email's own record stands in for a missing date.
 */
export function finalWeekUntilOf(record: TrialRecord): Date | null {
  if (record.row.finalWeekUntil) return record.row.finalWeekUntil;
  const key = feedbackKey(silentSinceOf(record), "final_week");
  const sentAt = record.history.uncertain.has(key) ? undefined : record.history.mailed.get(key);
  return sentAt ? finalWeekEnd(sentAt) : null;
}

/** Past the extra week with nothing heard: the founder may close it as planned. */
export function awaitingDecision(record: TrialRecord, now: Date): boolean {
  // Feedback sent inside the app clears the mark only at the next daily run.
  return (
    !!record.row.readyToCloseAt &&
    calendarDays(silentSinceOf(record), now, record.row.organization.timezone) >= REMINDER_AFTER_DAYS
  );
}

export const silentSinceOf = (record: TrialRecord) =>
  silentSince({
    startedAt: record.row.startedAt,
    lastFeedbackAt: record.lastFeedbackAt,
    silenceResetAt: record.row.silenceResetAt,
  });

/**
 * Owners whose end-of-trial notices this programme sends, so the ordinary trial
 * reminder leaves them alone. If the read fails they get the ordinary reminder:
 * one email too many beats a trial that ends without a word.
 */
export async function ownersInProgramme(db: Db, ownerIds: string[]): Promise<Set<string>> {
  if (ownerIds.length === 0) return new Set();
  try {
    const rows = await db.foundingTrialEnrolment.findMany({
      where: { closedAt: null, organization: { ownerId: { in: ownerIds } } },
      select: { organization: { select: { ownerId: true } } },
      take: ownerIds.length,
    });
    return new Set(rows.map((r) => r.organization.ownerId));
  } catch (err) {
    reportError(err, { stage: "founding-trial.owners-in-programme" });
    return new Set();
  }
}
