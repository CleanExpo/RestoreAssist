/**
 * RA-8843 / D-032 / D-033 — the live app runs the production jobs itself.
 *
 * Since D-033 this is the primary scheduler. Every five minutes it calls each
 * due route at the public address, one at a time, holding a claim for each
 * slot (lib/cron/cron-slots.ts): quarter-hour jobs in their own quarter hour,
 * daily jobs from their own hour. .github/workflows/cron-production.yml still
 * calls the same routes; whichever caller reaches a slot first runs it, and
 * the other is answered as skipped.
 *
 * Why: in December 2026 GitHub started only a few of the roughly 100 scheduled
 * runs a day, and its daily lines arrived 8 to 13 hours late.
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
 * One pass. Returns the routes it called. A job whose claim cannot be read or
 * written is logged and skipped; the rest still run.
 */
export async function runSchedulerBackup(
  send: typeof fetch = fetch,
): Promise<string[]> {
  const secret = readEnv("CRON_SECRET");
  if (!secret) return [];

  const fired: string[] = [];
  for (const cron of backupDueCrons(new Date())) {
    try {
      // Re-checks due-ness and earlier calls under the slot's lock.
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
  console.log("[scheduler-backup] on: running the due jobs every 5 minutes");
  return stopBackup;
}
