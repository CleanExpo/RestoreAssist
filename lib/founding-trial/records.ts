import { Prisma, type PrismaClient, type SubscriptionStatus } from "@prisma/client";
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
  emailsStoppedAt: true,
  finalWeekUntil: true,
  readyToCloseAt: true,
  closedAt: true,
  closedPrior: true,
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
 * Held while feedback is saved and while a trial is started, moved along or
 * closed, so feedback is never missed by a decision made at the same moment.
 */
export async function lockBusiness(tx: Prisma.TransactionClient, organizationId: string): Promise<void> {
  await tx.$queryRaw(
    Prisma.sql`SELECT "id" FROM "Organization" WHERE "id" = ${organizationId} FOR UPDATE`,
  );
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
  const earliest = new Date(Math.min(...rows.map((r) => r.startedAt.getTime())));
  const [feedback, jobs, ledger] = await Promise.all([
    db.feedback.groupBy({
      by: ["organizationId"],
      where: { createdAt: { gte: earliest }, organizationId: { in: orgIds }, ...SAYS_SOMETHING },
      _max: { createdAt: true },
    }),
    // Jobs since each business's own start, by its owner or its staff.
    db.$queryRaw<Array<{ id: string; jobs: number }>>(Prisma.sql`
      SELECT e."id", count(DISTINCT i."id")::int AS "jobs"
      FROM "FoundingTrialEnrolment" e
      JOIN "Organization" o ON o."id" = e."organizationId"
      JOIN "User" u ON u."id" = o."ownerId" OR u."organizationId" = o."id"
      JOIN "Inspection" i ON i."userId" = u."id" AND i."createdAt" >= e."startedAt"
      WHERE e."id" IN (${Prisma.join(rows.map((r) => r.id))})
      GROUP BY e."id"`),
    db.outboundEmailDelivery.findMany({
      where: { kind: { in: rows.map((r) => mailKind(r.id)) } },
      select: { idempotencyKey: true, kind: true, status: true, updatedAt: true, leaseExpiresAt: true },
      // About 60 messages is the most one business can receive in a trial.
      take: rows.length * 200,
    }),
  ]);

  const mailByKind = new Map<string, LedgerRow[]>();
  for (const m of ledger) mailByKind.set(m.kind, [...(mailByKind.get(m.kind) ?? []), m]);
  const lastFeedback = new Map(feedback.map((g) => [g.organizationId, g._max.createdAt]));
  const jobsOf = new Map(jobs.map((j) => [j.id, j.jobs]));

  return rows.map((row) => {
    const latest = lastFeedback.get(row.organizationId) ?? null;
    return {
      row,
      businessName: row.organization.tradingName || row.organization.name,
      lastFeedbackAt: latest && latest >= row.startedAt ? latest : null,
      jobs: jobsOf.get(row.id) ?? 0,
      history: mailHistory(row.id, mailByKind.get(mailKind(row.id)) ?? []),
    };
  });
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
    emailsStopped: !!row.emailsStoppedAt,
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

/**
 * Whether staff may give the extra week themselves. Also when both tries at its
 * email had an unknown outcome: the daily run will not start it on that, so
 * without this the business would have no next step.
 */
export function mayGiveExtraWeek(record: TrialRecord, now: Date): boolean {
  if (record.row.emailsStoppedAt) return false;
  return (
    awaitingDecision(record, now) ||
    !!record.row.finalWeekUntil ||
    record.history.uncertain.has(feedbackKey(silentSinceOf(record), "final_week"))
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

/** Grants before the event named its business, or before the event, name none. */
export function grantIsFor(payload: Prisma.JsonValue | undefined, organizationId: string): boolean {
  const named =
    payload && typeof payload === "object" && !Array.isArray(payload) ? payload.organizationId : undefined;
  return typeof named !== "string" || named === organizationId;
}
