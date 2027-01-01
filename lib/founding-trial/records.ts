import { Prisma, type AddonSku, type PrismaClient, type SubscriptionStatus } from "@prisma/client";
import { mailHistory, mailKind, type LedgerRow, type MailHistory } from "./delivery";
import {
  LAST_EXTRA_WEEK_DAYS_LEFT,
  REMINDER_AFTER_DAYS,
  calendarDays,
  endNoticeOf,
  feedbackKey,
  finalWeekEnd,
  hadTheirTime,
  silentSince,
  type TrialFacts,
} from "./policy";

export type Db = PrismaClient | Prisma.TransactionClient;

/** One trial of one business: a new grant restarts the same enrolment. */
export const trialKey = (enrolmentId: string, startedAt: Date) => `${enrolmentId}@${startedAt.getTime()}`;

/**
 * Feedback "f" given in the trial that enrolment "e" is running. Which trial that
 * was is written down when the feedback is saved (noteTrial), never worked out
 * from where its author belongs today.
 */
export const HEARD_IN_TRIAL = Prisma.sql`
  EXISTS (
    SELECT 1 FROM "FeedbackPlanningTicket" t
    WHERE t."feedbackId" = f."id"
      AND t."trials" @> ARRAY[e."id" || '@' || (extract(epoch FROM e."startedAt") * 1000)::bigint]
  )`;

const enrolmentSelect = {
  id: true,
  organizationId: true,
  startedAt: true,
  silenceResetAt: true,
  feedbackPausedAt: true,
  emailsStoppedAt: true,
  finalWeekUntil: true,
  readyToCloseAt: true,
  founderToldAt: true,
  closedAt: true,
  closedPrior: true,
  updatedAt: true,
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

/**
 * The trial ran out, and they are not on a plan. The app marks it EXPIRED only
 * when they next come in, so a lapsed TRIAL counts too.
 */
export function trialIsOver(owner: Parameters<typeof onTrial>[0], now: Date): boolean {
  return (
    !owner.subscriptionId &&
    !owner.lifetimeAccess &&
    !!owner.trialEndsAt &&
    (owner.subscriptionStatus === "EXPIRED" ||
      (owner.subscriptionStatus === "TRIAL" && owner.trialEndsAt.getTime() <= now.getTime()))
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

/** After the business, never before it, so no two of these wait on each other. */
export async function lockUser(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`);
}

/**
 * An owner's choice about these emails, for all their businesses. Turning them on
 * again starts the silence count again: the quiet was asked for. Asking twice to
 * stop is a new request: it changes the row, so a staff page opened between the two
 * cannot turn them on again.
 */
export async function saveEmailChoice(
  tx: Prisma.TransactionClient,
  ownerId: string,
  on: boolean,
  now: Date,
): Promise<void> {
  await tx.foundingTrialEnrolment.updateMany({
    where: { organization: { ownerId }, ...(on ? { emailsStoppedAt: { not: null } } : {}) },
    data: {
      emailsStoppedAt: on ? null : now,
      ...(on ? { silenceResetAt: now } : {}),
      finalWeekUntil: null,
      readyToCloseAt: null,
    },
  });
}

/**
 * Enrolments with everything the policy needs, a page at a time. Four reads per
 * page whatever its size, so the daily run does not slow down as trials grow.
 */
export async function trialRecords(
  db: Db,
  opts: { openOnly: boolean; after?: string; take: number; organizationId?: string; endsBefore?: Date },
): Promise<TrialRecord[]> {
  const rows = await db.foundingTrialEnrolment.findMany({
    where: {
      ...(opts.openOnly ? { closedAt: null } : {}),
      ...(opts.organizationId ? { organizationId: opts.organizationId } : {}),
      ...(opts.endsBefore ? { organization: { owner: { trialEndsAt: { lt: opts.endsBefore } } } } : {}),
      ...(opts.after ? { id: { gt: opts.after } } : {}),
    },
    orderBy: { id: "asc" },
    take: opts.take,
    select: enrolmentSelect,
  });
  if (rows.length === 0) return [];

  const ids = Prisma.join(rows.map((r) => r.id));
  const [feedback, jobs, ledger] = await Promise.all([
    db.$queryRaw<Array<{ id: string; latest: Date }>>(Prisma.sql`
      SELECT e."id", max(f."createdAt") AS "latest"
      FROM "FoundingTrialEnrolment" e
      JOIN "Feedback" f ON ${HEARD_IN_TRIAL}
      WHERE e."id" IN (${ids})
      GROUP BY e."id"`),
    // Jobs since each business's own start, by its owner or its staff.
    db.$queryRaw<Array<{ id: string; jobs: number }>>(Prisma.sql`
      SELECT e."id", count(DISTINCT i."id")::int AS "jobs"
      FROM "FoundingTrialEnrolment" e
      JOIN "Organization" o ON o."id" = e."organizationId"
      JOIN "User" u ON u."id" = o."ownerId" OR u."organizationId" = o."id"
      JOIN "Inspection" i ON i."userId" = u."id" AND i."createdAt" >= e."startedAt"
      WHERE e."id" IN (${ids})
      GROUP BY e."id"`),
    db.outboundEmailDelivery.findMany({
      where: { kind: { in: rows.map((r) => mailKind(r.id)) } },
      select: { idempotencyKey: true, kind: true, status: true, updatedAt: true, leaseExpiresAt: true, lastError: true },
      // About 60 messages is the most one business can receive in a trial.
      take: rows.length * 200,
    }),
  ]);

  const mailByKind = new Map<string, LedgerRow[]>();
  for (const m of ledger) mailByKind.set(m.kind, [...(mailByKind.get(m.kind) ?? []), m]);
  const lastFeedback = new Map(feedback.map((f) => [f.id, f.latest]));
  const jobsOf = new Map(jobs.map((j) => [j.id, j.jobs]));

  return rows.map((row) => ({
    row,
    businessName: row.organization.tradingName || row.organization.name,
    lastFeedbackAt: lastFeedback.get(row.id) ?? null,
    jobs: jobsOf.get(row.id) ?? 0,
    history: mailHistory(row.id, mailByKind.get(mailKind(row.id)) ?? []),
  }));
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
    uncertain: record.history.uncertain,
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

/**
 * Silent through every step there was time for: the founder may close it as
 * planned. That is the extra week, unless the trial was too near its end for one.
 * Once the week is over this does not wait for the next morning's run to mark it.
 */
export function awaitingDecision(record: TrialRecord, now: Date): boolean {
  const { readyToCloseAt, feedbackPausedAt, emailsStoppedAt } = record.row;
  const weekOver = !feedbackPausedAt && !emailsStoppedAt && !!finalWeekUntilOf(record);
  // hadTheirTime is never true while an extra week is still running.
  return (!!readyToCloseAt || weekOver) && stillSilent(record, now) && hadTheirTime(factsOf(record, now));
}

/**
 * Silent, and the trial runs out before the two weeks from their reminder do.
 * The founder is told in time to ring, but closing it now would still be early.
 */
export function endingInSilence(record: TrialRecord, now: Date): boolean {
  return !!record.row.readyToCloseAt && stillSilent(record, now) && !hadTheirTime(factsOf(record, now));
}

/** We cannot say it arrived, and no second try is on its way out this moment. */
const inDoubt = ({ history }: TrialRecord, key: string) => history.uncertain.has(key) && !history.sending.has(key);

/** Their last-chance email was refused, or went twice with an unknown outcome. */
export function lastChanceInDoubt(record: TrialRecord): boolean {
  const { emailsStoppedAt, organization } = record.row;
  const { trialEndsAt } = organization.owner;
  if (emailsStoppedAt || !trialEndsAt) return false;
  const { mailed, refused, uncertain } = record.history;
  const lastChance = (key: string) => endNoticeOf(key, trialEndsAt, organization.timezone) === 1;
  // The end may have moved within its day, so one day can have more than one key.
  if ([...mailed.keys()].some((key) => lastChance(key) && !uncertain.has(key))) return false;
  return [...refused].some(lastChance) || [...uncertain].some((key) => lastChance(key) && inDoubt(record, key));
}

/** The founder has not been emailed since this business began to wait on them. */
export function founderIsOwed(record: TrialRecord, now: Date): boolean {
  const { readyToCloseAt, founderToldAt } = record.row;
  return (
    !!readyToCloseAt &&
    stillSilent(record, now) &&
    (founderToldAt?.getTime() ?? 0) < readyToCloseAt.getTime()
  );
}

/** Feedback sent inside the app clears what was marked only at the next daily run. */
const stillSilent = (record: TrialRecord, now: Date) =>
  calendarDays(silentSinceOf(record), now, record.row.organization.timezone) >= REMINDER_AFTER_DAYS;

/** A step toward closing went out, but both tries had an unknown outcome. */
export function stuckOnUnconfirmedMail(record: TrialRecord): boolean {
  const since = silentSinceOf(record);
  return (["reminder", "final_week"] as const).some((step) =>
    inDoubt(record, feedbackKey(since, step)),
  );
}

/**
 * Whether staff may give the extra week themselves. Also when we cannot say the
 * reminders arrived: the daily run goes no further on that, so without this the
 * business would have no next step. One for each silence, whoever gave it. Never so late that the week would run into the
 * last three days, when only end-of-trial notices go and the founder is told the
 * trial is ending. Nor while feedback emails are paused: its reminder would not go.
 */
export function mayGiveExtraWeek(record: TrialRecord, now: Date): boolean {
  const { trialEndsAt } = record.row.organization.owner;
  if (record.row.emailsStoppedAt || record.row.feedbackPausedAt || !trialEndsAt) return false;
  if (calendarDays(now, trialEndsAt, record.row.organization.timezone) < LAST_EXTRA_WEEK_DAYS_LEFT) return false;
  if (finalWeekUntilOf(record)) return false;
  return (!!record.row.readyToCloseAt && stillSilent(record, now)) || stuckOnUnconfirmedMail(record);
}

export const silentSinceOf = (record: TrialRecord) =>
  silentSince({
    startedAt: record.row.startedAt,
    lastFeedbackAt: record.lastFeedbackAt,
    silenceResetAt: record.row.silenceResetAt,
  });

/** What a close took away, so that reopening can give it back. */
export interface ClosedPrior {
  ownerId: string;
  trialEndsAt: string;
  creditsRemaining: number | null;
  addons: Array<{ workspaceId: string; sku: AddonSku }>;
}

/** Whether a trial the founder closed had already reached its own end, so there is nothing to reopen. */
export function wasOverWhenClosed(row: Pick<EnrolmentRow, "closedAt" | "closedPrior">): boolean {
  const prior = row.closedPrior as unknown as ClosedPrior | null;
  return !!row.closedAt && !!prior && new Date(prior.trialEndsAt) <= row.closedAt;
}

/**
 * Whether a closed trial can be put back: closed by the founder, not moved to
 * another business, and the owner's account still exactly as the close left it.
 * Any later trial moved its end date, and what came before is not owed again.
 */
export function canReopen(row: Pick<EnrolmentRow, "closedAt" | "closedPrior" | "organization">): boolean {
  const { owner } = row.organization;
  return (
    !!row.closedAt &&
    !!row.closedPrior &&
    !wasOverWhenClosed(row) &&
    owner.subscriptionStatus === "EXPIRED" &&
    !owner.subscriptionId &&
    !owner.lifetimeAccess &&
    owner.trialEndsAt?.getTime() === row.closedAt.getTime()
  );
}

/** Owners on this programme, which has its own way of saying how long is left. */
export async function ownersInProgramme(db: Db, ownerIds: string[]): Promise<Set<string>> {
  if (ownerIds.length === 0) return new Set();
  const rows = await db.foundingTrialEnrolment.findMany({
    where: { closedAt: null, organization: { ownerId: { in: ownerIds } } },
    select: { organization: { select: { ownerId: true } } },
    take: ownerIds.length,
  });
  return new Set(rows.map((r) => r.organization.ownerId));
}

/** Grants before the event named its business, or before the event, name none. */
export function grantIsFor(payload: Prisma.JsonValue | undefined, organizationId: string): boolean {
  const named =
    payload && typeof payload === "object" && !Array.isArray(payload) ? payload.organizationId : undefined;
  return typeof named !== "string" || named === organizationId;
}
