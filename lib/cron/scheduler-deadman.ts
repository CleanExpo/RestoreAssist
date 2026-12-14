/**
 * RA-8843 / D-033 — notice that the production jobs have stopped running.
 *
 * cron-watchdog is itself a scheduled job, so it cannot report a scheduler that
 * has stopped. This check runs separately inside the live web service: every
 * quarter hour it asks when a quarter-hour tick job last started, whoever
 * called it (lastTickRun), and emails CRON_ALERT_EMAIL when that is more than
 * SCHEDULER_SILENT_AFTER_MINUTES ago.
 *
 * Since D-033 the app's own scheduler (scheduler-backup.ts) is the primary
 * caller and GitHub the backup, so GitHub being quiet is not an alarm. What
 * is: no job running at all, for example the app's scheduler stopped while
 * the app still answers, or every claimed call failing to run its job.
 *
 * This check only reports.
 *
 * A send that returns no message id is retried at the next check, even though
 * the provider may have accepted it (a timeout, or a server error after
 * acceptance). One outage can then produce a second email. That is deliberate:
 * a repeated alarm costs less than a missed one.
 *
 * What it cannot see: the app itself being down (smoke-prod.yml watches that
 * from outside, on the same GitHub schedule that has been unreliable), the
 * email provider refusing mail, and a tick job fired by hand, which counts as
 * a run.
 */

import { sendEmail } from "@/lib/email-send";
import { isProductionBuild, isVercelHost, readEnv } from "@/lib/env";
import { prisma } from "@/lib/prisma";
import {
  SCHEDULER_HEARTBEAT_JOBS,
  isSchedulerSilent,
  lastTickRun,
} from "./cron-slots";
import { PRODUCTION_ORIGIN } from "./production-schedule";
import { CRON_CLAIM_TRANSACTION_OPTIONS } from "./runner";

export {
  SCHEDULER_HEARTBEAT_JOBS,
  SCHEDULER_SILENT_AFTER_MINUTES,
} from "./cron-slots";

/** jobName of the rows that record each alert in CronJobRun. */
export const SCHEDULER_ALERT_JOB = "scheduler-deadman";

const REMINDER_AFTER_MINUTES = 6 * 60;
/** How long another instance's unfinished send holds the claim. */
const SENDING_CLAIM_MINUTES = 5;
const FIRST_CHECK_MS = 5 * 60_000;
const CHECK_EVERY_MS = 15 * 60_000;

export type SchedulerCheck =
  "alive" | "alerted" | "already-alerted" | "send-failed" | "no-recipient";

const before = (now: Date, minutes: number) =>
  new Date(now.getTime() - minutes * 60_000);

/**
 * One check. A database error is thrown to the caller: a read that failed says
 * nothing about the scheduler.
 */
export async function checkProductionScheduler(
  now: Date = new Date(),
): Promise<SchedulerCheck> {
  const lastCallAt = await lastTickRun(now);
  if (!isSchedulerSilent(lastCallAt, now)) return "alive";

  const to = readEnv("CRON_ALERT_EMAIL")?.trim();
  if (!to) {
    console.error(
      `[scheduler-watch] CRON_ALERT_EMAIL unset — the production scheduler has stopped (${describeLastCall(lastCallAt)}) and nobody was emailed`,
    );
    return "no-recipient";
  }

  const claim = await claimAlert(lastCallAt, now);
  if (!claim) return "already-alerted";

  let sent = false;
  try {
    sent = Boolean(await sendEmail({ to, ...alertEmail(lastCallAt, now) }));
  } catch (error) {
    console.error("[scheduler-watch] alert email failed", error);
  }
  await prisma.cronJobRun.update({
    where: { id: claim.id },
    data: {
      status: sent ? "completed" : "failed",
      completedAt: new Date(),
      itemsProcessed: sent ? 1 : 0,
    },
  });
  return sent ? "alerted" : "send-failed";
}

/**
 * Production runs more than one instance. Under a lock, the first one to ask
 * records the alert; the rest see that row. One alert per outage, repeated
 * every six hours while it lasts, and a failed send leaves nothing in the way
 * of the next check.
 */
function claimAlert(lastCallAt: Date | null, now: Date) {
  const reminderCutoff = before(now, REMINDER_AFTER_MINUTES);
  // An alert older than the last tick job run belongs to an earlier outage.
  const since =
    lastCallAt && lastCallAt > reminderCutoff ? lastCallAt : reminderCutoff;

  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('cron:' || ${SCHEDULER_ALERT_JOB}))`;

    const earlier = await tx.cronJobRun.findFirst({
      where: {
        jobName: SCHEDULER_ALERT_JOB,
        OR: [
          { status: "completed", startedAt: { gt: since } },
          {
            status: "running",
            startedAt: { gt: before(now, SENDING_CLAIM_MINUTES) },
          },
        ],
      },
      select: { id: true },
    });
    if (earlier) return null;

    return tx.cronJobRun.create({
      data: {
        jobName: SCHEDULER_ALERT_JOB,
        status: "running",
        startedAt: now,
      },
    });
  }, CRON_CLAIM_TRANSACTION_OPTIONS);
}

function describeLastCall(lastCallAt: Date | null): string {
  return lastCallAt
    ? `last start of ${HEARTBEAT_NAMES} ${lastCallAt.toISOString()}`
    : `no start of ${HEARTBEAT_NAMES} on record`;
}

const HEARTBEAT_NAMES = SCHEDULER_HEARTBEAT_JOBS.join(", ");

function alertEmail(lastCallAt: Date | null, now: Date) {
  const silence = lastCallAt
    ? `no monitored quarter-hour job has started for ${Math.floor((now.getTime() - lastCallAt.getTime()) / 60_000)} minutes`
    : "no monitored quarter-hour job on record";
  return {
    subject: `RestoreAssist: production scheduler has stopped (${silence})`,
    html: `
  <div style="font-family:system-ui,sans-serif;">
    <h2 style="margin:0 0 8px;">RestoreAssist production scheduler has stopped</h2>
    <p>None of the monitored quarter-hour jobs has started on the live app, whoever called it: ${describeLastCall(lastCallAt)} (checked ${now.toISOString()}). This says nothing about the daily jobs or the storage jobs, which this check does not watch.</p>
    <p>The live app calls the jobs itself every five minutes and GitHub calls the same routes as a backup (D-033), so neither has started one of these jobs. CronJobRun rows named cron-backup:* show what the app's scheduler claimed and what failed.</p>
    <ol>
      <li>Read the live app's logs for lines starting [scheduler-backup]: "off" means the scheduler did not start, "did not run" means a claim failed.</li>
      <li>On GitHub, open the workflow "Cron — Production scheduled jobs" and read the newest run.</li>
      <li>After it recovers, check the daily jobs that fell in the gap.</li>
    </ol>
    <p>Sent by the live app itself. A reminder follows every six hours until a job runs again.</p>
  </div>`,
  };
}

function namesLiveHost(address: string | undefined): boolean {
  if (!address) return false;
  try {
    return new URL(address).origin === PRODUCTION_ORIGIN;
  } catch {
    return false;
  }
}

/** Null on the live host; otherwise why this process does not watch. */
export function schedulerWatchDisabledReason(): string | null {
  if (!isProductionBuild()) return "not a production build";
  if (isVercelHost())
    return "the Vercel project is the sandbox, not the live host";
  const live = [readEnv("NEXT_PUBLIC_APP_URL"), readEnv("NEXTAUTH_URL")].some(
    namesLiveHost,
  );
  return live
    ? null
    : `neither NEXT_PUBLIC_APP_URL nor NEXTAUTH_URL is ${PRODUCTION_ORIGIN}`;
}

let stopWatching: (() => void) | null = null;

/** Start the quarter-hour check on the live host. Returns a stop function. */
export function startSchedulerWatch(): () => void {
  const off = schedulerWatchDisabledReason();
  if (off) {
    console.log(`[scheduler-watch] off: ${off}`);
    return () => {};
  }
  if (stopWatching) return stopWatching;

  const run = () => {
    checkProductionScheduler().then(
      (result) => {
        if (result !== "alive") console.log(`[scheduler-watch] ${result}`);
      },
      (error) => {
        console.error("[scheduler-watch] check did not run", error);
      },
    );
  };
  let repeating: ReturnType<typeof setInterval> | undefined;
  const first = setTimeout(() => {
    run();
    repeating = setInterval(run, CHECK_EVERY_MS);
    repeating.unref?.();
  }, FIRST_CHECK_MS);
  first.unref?.();

  stopWatching = () => {
    clearTimeout(first);
    if (repeating) clearInterval(repeating);
    stopWatching = null;
  };
  console.log("[scheduler-watch] on: checking the scheduler every 15 minutes");
  return stopWatching;
}
