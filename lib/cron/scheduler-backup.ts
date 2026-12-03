/**
 * RA-8843 / D-032 — the live app fires the production jobs when GitHub goes
 * silent.
 *
 * .github/workflows/cron-production.yml stays the primary scheduler. This runs
 * inside the live web service and does nothing until no outside call to a
 * quarter-hour tick job has been recorded for SCHEDULER_SILENT_AFTER_MINUTES.
 * Then it calls the due routes at the same public address GitHub uses, one at a
 * time, holding a claim for each slot (lib/cron/cron-slots.ts).
 *
 * One attempt per slot: a claim whose call failed is marked failed and not
 * retried, though GitHub may still run that slot. It cannot help while the app
 * is down.
 *
 * Off switch: revert and deploy.
 */

import { readEnv } from "@/lib/env";
import {
  BACKUP_CLAIM_HEADER,
  backupDueCrons,
  claimBackupSlot,
  finishBackupClaim,
  isSchedulerSilent,
  lastOutsideTickCall,
} from "./cron-slots";
import { PRODUCTION_ORIGIN } from "./production-schedule";
import { schedulerWatchDisabledReason } from "./scheduler-deadman";

/** Longer than the slowest enabled route may run (sync-invoices, 300 s). */
const REQUEST_TIMEOUT_MS = 330_000;
const FIRST_CHECK_MS = 5 * 60_000;
const CHECK_EVERY_MS = 5 * 60_000;

/** Call one route holding its claim, and record how the call ended. */
async function fire(
  path: string,
  claimId: string,
  secret: string,
  send: typeof fetch,
): Promise<void> {
  let failure: string | null;
  try {
    const response = await send(
      new URL(`/api/cron/${path}`, PRODUCTION_ORIGIN),
      {
        method: "GET",
        headers: {
          authorization: `Bearer ${secret}`,
          [BACKUP_CLAIM_HEADER]: claimId,
        },
        // A redirect is a failed run; the secret goes nowhere else.
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    // Only the status is read; the body is never kept or logged.
    await response.body?.cancel().catch(() => {});
    failure = response.ok ? null : `HTTP ${response.status}`;
  } catch (error) {
    failure = error instanceof Error ? error.name : "unknown error";
  }
  const recorded = await finishBackupClaim(claimId, failure);
  console.log(`[scheduler-backup] ${path}: ${recorded ?? "ran"}`);
}

/**
 * One pass. Returns the routes it called. A database error before the first
 * claim is thrown: a read that failed says nothing about the scheduler.
 */
export async function runSchedulerBackup(
  send: typeof fetch = fetch,
): Promise<string[]> {
  const secret = readEnv("CRON_SECRET");
  if (!secret) return [];
  const now = new Date();
  if (!isSchedulerSilent(await lastOutsideTickCall(), now)) return [];

  const fired: string[] = [];
  for (const cron of backupDueCrons(now)) {
    try {
      // Re-checks silence and due-ness under the slot's lock.
      const claimId = await claimBackupSlot(cron);
      if (!claimId) continue;
      fired.push(cron.path);
      await fire(cron.path, claimId, secret, send);
    } catch (error) {
      // One job never starves the rest.
      console.error(`[scheduler-backup] ${cron.path} did not run`, error);
    }
  }
  return fired;
}

let stopBackup: (() => void) | null = null;

/** Start the five-minute check on the live host. Returns a stop function. */
export function startSchedulerBackup(): () => void {
  const off =
    schedulerWatchDisabledReason() ??
    (readEnv("CRON_SECRET") ? null : "CRON_SECRET is unset");
  if (off) {
    console.log(`[scheduler-backup] off: ${off}`);
    return () => {};
  }
  if (stopBackup) return stopBackup;

  let passing = false;
  const run = () => {
    if (passing) return;
    passing = true;
    runSchedulerBackup()
      .catch((error) => {
        console.error("[scheduler-backup] check did not run", error);
      })
      .finally(() => {
        passing = false;
      });
  };
  let repeating: ReturnType<typeof setInterval> | undefined;
  const first = setTimeout(() => {
    run();
    repeating = setInterval(run, CHECK_EVERY_MS);
    repeating.unref?.();
  }, FIRST_CHECK_MS);
  first.unref?.();

  stopBackup = () => {
    clearTimeout(first);
    if (repeating) clearInterval(repeating);
    stopBackup = null;
  };
  console.log("[scheduler-backup] on: checking the scheduler every 5 minutes");
  return stopBackup;
}
