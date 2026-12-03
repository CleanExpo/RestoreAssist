/**
 * RA-8843 — notice, from outside GitHub Actions, that the production scheduler
 * has stopped.
 *
 * .github/workflows/cron-production.yml is the only thing that calls the live
 * cron routes (D-027), and cron-watchdog is one of those routes, so when GitHub
 * stops starting jobs the alarm stops with it. This check runs inside the live
 * web service instead: every quarter hour it asks when a tick job last started
 * (CronJobRun) and emails CRON_ALERT_EMAIL when that is too long ago.
 *
 * It only reports. It never runs a cron job and never changes the schedule.
 *
 * A send that returns no message id is retried at the next check, even though
 * the provider may have accepted it (a timeout, or a server error after
 * acceptance). One outage can then produce a second email. That is deliberate:
 * a repeated alarm costs less than a missed one.
 *
 * What it cannot see: the app itself being down (smoke-prod.yml watches that
 * from outside), the email provider refusing mail, and a job fired by hand,
 * which counts as a run.
 */

import { sendEmail } from "@/lib/email-send";
import { isProductionBuild, isVercelHost, readEnv } from "@/lib/env";
import { prisma } from "@/lib/prisma";
import { PRODUCTION_MONITORED_CRONS } from "./expected-jobs";
import { PRODUCTION_ENABLED, PRODUCTION_ORIGIN } from "./production-schedule";
import { CRON_CLAIM_TRANSACTION_OPTIONS } from "./runner";

/** jobName of the rows that record each alert in CronJobRun. */
export const SCHEDULER_ALERT_JOB = "scheduler-deadman";

/** Jobs the quarter-hour tick starts that also write a CronJobRun row. */
export const SCHEDULER_HEARTBEAT_JOBS: readonly string[] =
  PRODUCTION_MONITORED_CRONS.filter((monitored) =>
    PRODUCTION_ENABLED.some(
      (cron) =>
        cron.path === monitored.path && !cron.cadence.startsWith("daily@"),
    ),
  ).map((monitored) => monitored.jobName);

/**
 * From 1 November to 1 December 2026 GitHub never left more than 81 minutes
 * between two scheduled runs (2,946 runs), so two hours of silence is a stop,
 * not a late start.
 */
export const SCHEDULER_SILENT_AFTER_MINUTES = 120;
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
  const last = await prisma.cronJobRun.findFirst({
    where: { jobName: { in: [...SCHEDULER_HEARTBEAT_JOBS] } },
    orderBy: { startedAt: "desc" },
    select: { startedAt: true },
  });
  const lastRunAt = last?.startedAt ?? null;
  if (lastRunAt && lastRunAt >= before(now, SCHEDULER_SILENT_AFTER_MINUTES)) {
    return "alive";
  }

  const to = readEnv("CRON_ALERT_EMAIL")?.trim();
  if (!to) {
    console.error(
      `[scheduler-watch] CRON_ALERT_EMAIL unset — the production scheduler has stopped (${describeLastRun(lastRunAt)}) and nobody was emailed`,
    );
    return "no-recipient";
  }

  const claim = await claimAlert(lastRunAt, now);
  if (!claim) return "already-alerted";

  let sent = false;
  try {
    sent = Boolean(await sendEmail({ to, ...alertEmail(lastRunAt, now) }));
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
function claimAlert(lastRunAt: Date | null, now: Date) {
  const reminderCutoff = before(now, REMINDER_AFTER_MINUTES);
  // An alert older than the last run belongs to an earlier outage.
  const since =
    lastRunAt && lastRunAt > reminderCutoff ? lastRunAt : reminderCutoff;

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

function describeLastRun(lastRunAt: Date | null): string {
  return lastRunAt
    ? `last tick job started ${lastRunAt.toISOString()}`
    : "no run on record";
}

function alertEmail(lastRunAt: Date | null, now: Date) {
  const silence = lastRunAt
    ? `no cron run for ${Math.floor((now.getTime() - lastRunAt.getTime()) / 60_000)} minutes`
    : "no cron run on record";
  return {
    subject: `RestoreAssist: production scheduler has stopped (${silence})`,
    html: `
  <div style="font-family:system-ui,sans-serif;">
    <h2 style="margin:0 0 8px;">RestoreAssist production scheduler has stopped</h2>
    <p>Nothing is calling the live cron routes: ${describeLastRun(lastRunAt)} (checked ${now.toISOString()}).</p>
    <p>While this lasts the live site runs none of its timed jobs, including payment and invoice sync, webhook retries, storage mirroring, trial reminders and the cron watchdog.</p>
    <ol>
      <li>On GitHub, open the workflow "Cron — Production scheduled jobs" and read the newest run.</li>
      <li>A job with no steps was never started: check the account's Billing and plans page.</li>
      <li>After it recovers, check the daily jobs that fell in the gap.</li>
    </ol>
    <p>Sent by the live app itself. A reminder follows every six hours until a run arrives.</p>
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
