/**
 * RA-8843 / D-032 / D-033 — the one owner of the rules that stop the live
 * app's scheduler and GitHub running the same slot of a production job.
 *
 * Since D-033 the live app is the primary caller and GitHub the backup. The
 * names below still say "backup" for the app's claims: they are the ids of
 * rows already in CronJobRun, and renaming them would orphan those rows.
 *
 * Both sides write CronJobRun rows with fixed ids, so there is no migration:
 *  - cron-external:<path>         one row per route, holding when something
 *                                 other than the app's scheduler last called it
 *  - cron-backup:<path>:<slot>    one row per slot the app's scheduler claimed
 * and both take the advisory lock cron-slot:<path> before they claim or record.
 *
 * A slot is the UTC quarter hour a tick job runs in, or for a daily job the
 * latest HH:00 UTC at or before now.
 */

import type { Prisma } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";
import { apiErrorMessage } from "@/lib/api-error-message";
import { prisma } from "@/lib/prisma";
import { PRODUCTION_MONITORED_CRONS } from "./expected-jobs";
import {
  PRODUCTION_ENABLED,
  PRODUCTION_TICK_SCHEDULE,
  dailyHour,
  dailySlotStart,
  dueProductionCrons,
  type ProductionCadence,
  type ProductionCron,
} from "./production-schedule";
import { CRON_CLAIM_TRANSACTION_OPTIONS } from "./runner";

/** Sent by the backup with the id of the claim it holds for that call. */
export const BACKUP_CLAIM_HEADER = "x-cron-backup-claim";
export const BACKUP_REFUSAL_REASON =
  "the live app's scheduler has claimed this slot";

/**
 * A heartbeat job is due every quarter hour, so two hours with no run from any
 * caller is a stopped scheduler, not a slow one.
 */
export const SCHEDULER_SILENT_AFTER_MINUTES = 120;
/** A claim still "running" after this long belongs to a call that was lost. */
const RUNNING_CLAIM_MINUTES = 10;
/** How far ahead of this clock a recorded start may be and still count. */
const FUTURE_SKEW_MINUTES = 5;
/**
 * A daily slot comes once a day, so a claim whose call failed is tried again
 * on later passes, up to this many attempts in all. Never for a tick job: its
 * next quarter is fifteen minutes away.
 */
export const DAILY_CLAIM_ATTEMPTS = 3;
/** Claim rows older than this are removed; nothing reads them after a day. */
const CLAIM_RETENTION_DAYS = 14;
/** metadata of a claim whose call the gate let through. */
const CLAIM_ACCEPTED = "accepted";
const QUARTER_HOUR_MS = 15 * 60_000;

const TICK_CRONS = PRODUCTION_ENABLED.filter(
  (cron) => dailyHour(cron.cadence) === null,
);

/** Jobs the quarter-hour tick starts that also write a CronJobRun row. */
export const SCHEDULER_HEARTBEAT_JOBS: readonly string[] =
  PRODUCTION_MONITORED_CRONS.filter((monitored) =>
    TICK_CRONS.some((cron) => cron.path === monitored.path),
  ).map((monitored) => monitored.jobName);

export const externalCallId = (path: string) => `cron-external:${path}`;
export const backupJobName = (path: string) => `cron-backup:${path}`;
export const backupClaimId = (path: string, slot: Date) =>
  `${backupJobName(path)}:${slot.toISOString()}`;

const minutesBefore = (now: Date, minutes: number) =>
  new Date(now.getTime() - minutes * 60_000);

export function slotStart(cadence: ProductionCadence, now: Date): Date {
  return (
    dailySlotStart(cadence, now) ??
    new Date(Math.floor(now.getTime() / QUARTER_HOUR_MS) * QUARTER_HOUR_MS)
  );
}

type Db = Pick<Prisma.TransactionClient, "cronJobRun">;

const lockSlot = (tx: Prisma.TransactionClient, path: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('cron-slot:' || ${path}))`;

/**
 * When a quarter-hour tick job last started, whoever called it: the app's own
 * scheduler, GitHub, or a person. Null when nothing is on record. A run that
 * failed still counts: it shows the scheduler is calling, and cron-watchdog
 * reports the failure.
 */
export async function lastTickRun(
  now: Date = new Date(),
  db: Db = prisma,
): Promise<Date | null> {
  const run = await db.cronJobRun.findFirst({
    where: {
      jobName: { in: [...SCHEDULER_HEARTBEAT_JOBS] },
      // A start dated ahead of now (an instance with a fast clock) would keep
      // the alarm quiet until long after the jobs stopped.
      startedAt: { lte: minutesBefore(now, -FUTURE_SKEW_MINUTES) },
    },
    orderBy: { startedAt: "desc" },
    select: { startedAt: true },
  });
  return run?.startedAt ?? null;
}

export function isSchedulerSilent(lastRun: Date | null, now: Date): boolean {
  return (
    !lastRun || lastRun < minutesBefore(now, SCHEDULER_SILENT_AFTER_MINUTES)
  );
}

/**
 * The jobs the app's scheduler fires at `now`: the ones a tick starting now
 * would fire, and every daily job. A daily job's slot begins at its hour, so
 * claimBackupSlot runs it once from that hour, not hours later when a GitHub
 * line finally arrives.
 */
export function backupDueCrons(now: Date): ProductionCron[] {
  const tick = dueProductionCrons(PRODUCTION_TICK_SCHEDULE, now);
  if (!tick.ok) {
    throw new Error(apiErrorMessage(tick.error) ?? "unknown tick schedule");
  }
  const daily = PRODUCTION_ENABLED.filter(
    (cron) => dailyHour(cron.cadence) !== null,
  );
  // Daily jobs first: the pass is serial, and a slow tick job must not push a
  // once-a-day job (customer email among them) later into its hour.
  return [...daily, ...tick.jobs];
}

/**
 * Claim the current slot of one job for the app's scheduler. Null when it must
 * not run: no longer due (earlier jobs in the pass may have run past its slot),
 * the route was already called from outside since the slot started (a daily
 * job: or run, by anyone), or the slot is already claimed. An outside call uses
 * only its own slot: it never stands the app's scheduler down.
 *
 * A daily job's claim is taken again (DAILY_CLAIM_ATTEMPTS in all) on one
 * fact only: the claim is at least RUNNING_CLAIM_MINUTES old and no run of
 * the job, of any status, has started in the slot. runCronJob writes that row
 * the moment the job starts, so its absence proves no work began, whatever
 * the call answered and whether or not the claim's outcome was recorded. A
 * run that started and failed is not retried by the app.
 */
export function claimBackupSlot(cron: ProductionCron): Promise<string | null> {
  return prisma.$transaction(async (tx) => {
    await lockSlot(tx, cron.path);
    const now = new Date();
    if (!backupDueCrons(now).some((due) => due.path === cron.path)) return null;

    const slot = slotStart(cron.cadence, now);
    const daily = dailyHour(cron.cadence) !== null;
    // A tick job: an outside call has used the quarter. A daily job: a run of
    // any origin and any status has used the day's slot. An outside call
    // alone does not: it may have failed before the job started.
    const since = await tx.cronJobRun.findFirst({
      where: daily
        ? { jobName: cron.path, startedAt: { gte: slot } }
        : { jobName: externalCallId(cron.path), startedAt: { gte: slot } },
      select: { id: true },
    });
    if (since) return null;

    const id = backupClaimId(cron.path, slot);
    const claimed = await tx.cronJobRun.findUnique({
      where: { id },
      select: { startedAt: true, itemsProcessed: true },
    });
    if (claimed) {
      // itemsProcessed on a claim row counts the attempts after the first.
      // The claim's status and the call's answer are not consulted: either
      // can be wrong (an unreadable answer, a lost write); the run row is not.
      const retryable =
        daily &&
        claimed.itemsProcessed + 1 < DAILY_CLAIM_ATTEMPTS &&
        claimed.startedAt <= minutesBefore(now, RUNNING_CLAIM_MINUTES);
      if (!retryable) return null;
      await tx.cronJobRun.update({
        where: { id },
        data: {
          status: "running",
          startedAt: now,
          completedAt: null,
          metadata: null,
          errorMessage: null,
          itemsProcessed: claimed.itemsProcessed + 1,
        },
      });
      return id;
    }

    await tx.cronJobRun.create({
      data: {
        id,
        jobName: backupJobName(cron.path),
        status: "running",
        startedAt: now,
      },
    });
    return id;
  }, CRON_CLAIM_TRANSACTION_OPTIONS);
}

/**
 * Record how the backup's call ended and return what was recorded: null for
 * completed. A claim completes only if the gate accepted its call, so a success
 * answer from anything else is a failure. `failure` is a status code or an
 * error name, never a response body.
 */
export async function finishBackupClaim(
  id: string,
  failure: string | null,
): Promise<string | null> {
  const completedAt = new Date();
  if (!failure) {
    const ran = await prisma.cronJobRun.updateMany({
      where: { id, metadata: CLAIM_ACCEPTED },
      data: { status: "completed", completedAt },
    });
    if (ran.count === 1) return null;
  }
  const errorMessage = failure ?? "claim not accepted";
  await prisma.cronJobRun.update({
    where: { id },
    data: { status: "failed", completedAt, errorMessage },
  });
  return errorMessage;
}

/**
 * Remove the app scheduler's claim rows older than CLAIM_RETENTION_DAYS. It
 * writes about 360 a day; no rule reads one after its day has passed. Returns
 * how many were removed.
 */
export async function purgeOldClaims(now: Date = new Date()): Promise<number> {
  return prisma.$transaction(async (tx) => {
    // A cleanup waiting on a locked row gives up instead of holding a
    // connection; the next cleanup, six hours on, tries again.
    await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
    await tx.$executeRaw`SET LOCAL statement_timeout = '30s'`;
    const removed = await tx.cronJobRun.deleteMany({
      where: {
        jobName: {
          in: PRODUCTION_ENABLED.map((cron) => backupJobName(cron.path)),
        },
        startedAt: { lt: minutesBefore(now, CLAIM_RETENTION_DAYS * 24 * 60) },
      },
    });
    return removed.count;
  });
}

/**
 * Let the backup's call run: only with the claim for the slot it arrives in, by
 * this gate's own clock, still young enough to refuse others, and only once.
 * False on a database error: a claim that cannot be confirmed runs nothing.
 */
async function acceptBackupCall(
  cron: ProductionCron,
  claimId: string,
): Promise<boolean> {
  const now = new Date();
  if (claimId !== backupClaimId(cron.path, slotStart(cron.cadence, now))) {
    return false;
  }
  try {
    const accepted = await prisma.cronJobRun.updateMany({
      where: {
        id: claimId,
        status: "running",
        startedAt: { gt: minutesBefore(now, RUNNING_CLAIM_MINUTES) },
        metadata: null,
      },
      data: { metadata: CLAIM_ACCEPTED },
    });
    return accepted.count === 1;
  } catch (error) {
    console.error(`[cron-slot] ${cron.path}: claim not confirmed`, error);
    return false;
  }
}

const refused = () =>
  NextResponse.json({
    status: "skipped",
    reason: BACKUP_REFUSAL_REASON,
    itemsProcessed: 0,
  });

/**
 * Record a call made without the backup's claim; true when the backup has run,
 * or is running, this slot.
 *
 * A call refused because the claim is still running is not recorded: the
 * backup's own call, arriving without its claim header, looks exactly like
 * that, and must not read as the scheduler having called.
 */
function recordOutsideCall(cron: ProductionCron): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await lockSlot(tx, cron.path);
    const now = new Date();
    const claim = await tx.cronJobRun.findUnique({
      where: { id: backupClaimId(cron.path, slotStart(cron.cadence, now)) },
      select: { status: true, startedAt: true },
    });
    if (
      claim?.status === "running" &&
      claim.startedAt > minutesBefore(now, RUNNING_CLAIM_MINUTES)
    ) {
      return true;
    }
    const id = externalCallId(cron.path);
    await tx.cronJobRun.upsert({
      where: { id },
      create: {
        id,
        jobName: id,
        status: "completed",
        startedAt: now,
        completedAt: now,
      },
      update: { startedAt: now, completedAt: now },
    });
    return claim?.status === "completed";
  }, CRON_CLAIM_TRANSACTION_OPTIONS);
}

/**
 * Every enabled production route calls this after its auth check. Null means
 * run the job; a response means answer with it and do nothing.
 *
 * A call naming one of this route's backup claims is the backup's: it runs or
 * is refused, and is never recorded as an outside call.
 *
 * Any other call is refused when the backup has run, or is running, this slot,
 * and is recorded, which stands the backup down, unless the backup is still
 * running it. A database error on such a call runs the job: the gate must never
 * be what stops the schedule.
 */
export async function gateScheduledCall(
  request: NextRequest,
  path: string,
): Promise<NextResponse | null> {
  const cron = PRODUCTION_ENABLED.find((enabled) => enabled.path === path);
  if (!cron) return null;
  // Told apart by the id alone, so no database read decides which it is.
  const claimId = request.headers.get(BACKUP_CLAIM_HEADER);
  if (claimId?.startsWith(`${backupJobName(path)}:`)) {
    return (await acceptBackupCall(cron, claimId)) ? null : refused();
  }
  try {
    if (!(await recordOutsideCall(cron))) return null;
  } catch (error) {
    console.error(
      `[cron-slot] ${path}: the slot check did not run; running the job`,
      error,
    );
    return null;
  }
  return refused();
}
