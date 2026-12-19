/**
 * Health watch: the live web service checks its own public /api/health and
 * emails CRON_ALERT_EMAIL when the check keeps failing.
 *
 * Why: the scheduler dead-man alarm (lib/cron/scheduler-deadman.ts) only
 * notices that jobs stopped. It cannot see a database that has gone away
 * (/api/health answers 503 while the app still serves pages) or a broken
 * edge-to-app path. smoke-prod.yml watches from outside on GitHub's schedule,
 * which has been late, and opens an issue rather than sending email.
 *
 * Timing (measured on a simulated clock in __tests__/health-watch.test.ts):
 * a check runs every 5 minutes; the alert goes out on the second failed check
 * in a row, so it arrives within HEALTH_ALERT_WITHIN_MS of the outage starting
 * (two intervals plus two probe time-outs, about 10.5 minutes). One failed
 * check alone never emails: a deploy restart is a single blip.
 *
 * State is kept in memory, deliberately. The alert must still work when the
 * database is the thing that is down, so it cannot claim its alert in a table
 * as scheduler-deadman does. Production runs one instance (.do/app.yaml); a
 * second instance would send its own copy, which costs less than a missed one.
 *
 * What it cannot see: the whole instance being down (nothing is running to
 * send the mail), the email provider refusing mail, and a process restarted
 * mid-outage (the count starts again, so the alert is at most one interval
 * later). A free external monitor on /api/health covers the first; see
 * docs/operations/RESTORE-RUNBOOK.md, founder items.
 */

import { sendEmail } from "@/lib/email-send";
import { readEnv } from "@/lib/env";
import { reportError } from "@/lib/observability";
import { PRODUCTION_ORIGIN } from "@/lib/cron/production-schedule";
import { schedulerWatchDisabledReason } from "@/lib/cron/scheduler-deadman";

export const HEALTH_CHECK_EVERY_MS = 5 * 60_000;
export const HEALTH_FIRST_CHECK_MS = 2 * 60_000;
export const HEALTH_PROBE_TIMEOUT_MS = 15_000;
export const HEALTH_FAILURES_BEFORE_ALERT = 2;
export const HEALTH_REMINDER_AFTER_MS = 6 * 60 * 60_000;
/** Worst case from the outage starting to the alert being sent. */
export const HEALTH_ALERT_WITHIN_MS =
  HEALTH_FAILURES_BEFORE_ALERT *
  (HEALTH_CHECK_EVERY_MS + HEALTH_PROBE_TIMEOUT_MS);

export interface ProbeResult {
  ok: boolean;
  detail: string;
}

export type HealthCheckOutcome =
  | "healthy"
  | "failing"
  | "alerted"
  | "still-failing"
  | "reminded"
  | "recovered"
  | "send-failed"
  | "no-recipient";

/**
 * One probe of the public health route. Only the status is read. A 2xx passes
 * (a "degraded" 200 means a recommended setting is missing, not an outage); a
 * 503, a redirect, a time-out or a network error fails.
 */
export async function probeHealth(
  send: typeof fetch = fetch,
): Promise<ProbeResult> {
  try {
    const response = await send(new URL("/api/health", PRODUCTION_ORIGIN), {
      method: "GET",
      redirect: "manual",
      headers: { "user-agent": "restoreassist-health-watch" },
      signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => {});
    return response.status >= 200 && response.status < 300
      ? { ok: true, detail: `HTTP ${response.status}` }
      : { ok: false, detail: `HTTP ${response.status}` };
  } catch (error) {
    return {
      ok: false,
      detail: error instanceof Error ? error.name : "unknown error",
    };
  }
}

interface WatcherDeps {
  probe: () => Promise<ProbeResult>;
  send: typeof sendEmail;
  recipient: () => string | undefined;
}

export function createHealthWatcher(deps: WatcherDeps) {
  let consecutiveFailures = 0;
  let alertedAt: Date | null = null;
  let lastEmailAt: Date | null = null;

  const mail = (kind: "down" | "recovered", detail: string, now: Date) => ({
    subject:
      kind === "down"
        ? `RestoreAssist: health check is failing (${detail})`
        : "RestoreAssist: health check recovered",
    html:
      kind === "down"
        ? `<div style="font-family:system-ui,sans-serif;"><h2>RestoreAssist health check is failing</h2>
<p>${HEALTH_FAILURES_BEFORE_ALERT} checks in a row of ${PRODUCTION_ORIGIN}/api/health have failed (last: ${detail}, ${now.toISOString()}).</p>
<ol><li>Open ${PRODUCTION_ORIGIN}/api/health. A 503 with <code>database: error</code> means the database cannot be reached.</li>
<li>Read the live app logs for lines starting [error].</li>
<li>If the database is down, follow docs/operations/RESTORE-RUNBOOK.md.</li></ol>
<p>Sent by the live app itself. A reminder follows every 6 hours until it recovers.</p></div>`
        : `<div style="font-family:system-ui,sans-serif;"><h2>RestoreAssist health check recovered</h2><p>${PRODUCTION_ORIGIN}/api/health answered normally at ${now.toISOString()}.</p></div>`,
  });

  async function emit(
    kind: "down" | "recovered",
    detail: string,
    now: Date,
  ): Promise<"sent" | "failed" | "no-recipient"> {
    const to = deps.recipient()?.trim();
    if (!to) {
      console.error(
        `[health-watch] CRON_ALERT_EMAIL unset: health check ${kind} (${detail}) and nobody was emailed`,
      );
      return "no-recipient";
    }
    try {
      const id = await deps.send({ to, ...mail(kind, detail, now) });
      return id ? "sent" : "failed";
    } catch (error) {
      reportError(error, { stage: "health-watch-send" });
      return "failed";
    }
  }

  return {
    async check(now: Date = new Date()): Promise<HealthCheckOutcome> {
      const result = await deps.probe();

      if (result.ok) {
        consecutiveFailures = 0;
        if (!alertedAt) return "healthy";
        const sent = await emit("recovered", result.detail, now);
        // A recovery email that did not go is tried again at the next check.
        if (sent === "failed") return "send-failed";
        alertedAt = null;
        lastEmailAt = null;
        return "recovered";
      }

      consecutiveFailures += 1;
      if (consecutiveFailures < HEALTH_FAILURES_BEFORE_ALERT) return "failing";

      if (alertedAt && lastEmailAt) {
        if (now.getTime() - lastEmailAt.getTime() < HEALTH_REMINDER_AFTER_MS) {
          return "still-failing";
        }
        const sent = await emit("down", result.detail, now);
        if (sent === "sent") lastEmailAt = now;
        if (sent === "no-recipient") return "no-recipient";
        return sent === "sent" ? "reminded" : "send-failed";
      }

      const sent = await emit("down", result.detail, now);
      if (sent === "no-recipient") return "no-recipient";
      if (sent === "failed") return "send-failed";
      alertedAt = now;
      lastEmailAt = now;
      return "alerted";
    },
  };
}

let stopWatching: (() => void) | null = null;

/** Start the health watch on the live host. Returns a stop function. */
export function startHealthWatch(): () => void {
  const off = schedulerWatchDisabledReason();
  if (off) {
    console.log(`[health-watch] off: ${off}`);
    return () => {};
  }
  if (stopWatching) return stopWatching;

  const watcher = createHealthWatcher({
    probe: () => probeHealth(),
    send: sendEmail,
    recipient: () => readEnv("CRON_ALERT_EMAIL"),
  });
  const run = () => {
    watcher.check().then(
      (outcome) => {
        if (outcome !== "healthy") console.log(`[health-watch] ${outcome}`);
      },
      (error) => reportError(error, { stage: "health-watch-check" }),
    );
  };
  let repeating: ReturnType<typeof setInterval> | undefined;
  const first = setTimeout(() => {
    run();
    repeating = setInterval(run, HEALTH_CHECK_EVERY_MS);
    repeating.unref?.();
  }, HEALTH_FIRST_CHECK_MS);
  first.unref?.();

  stopWatching = () => {
    clearTimeout(first);
    if (repeating) clearInterval(repeating);
    stopWatching = null;
  };
  console.log("[health-watch] on: checking /api/health every 5 minutes");
  return stopWatching;
}
