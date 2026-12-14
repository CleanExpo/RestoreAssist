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
 * A tick job gets one attempt per quarter hour. A daily job's failed call is
 * tried again on later passes, up to DAILY_CLAIM_ATTEMPTS, while no run has
 * started in its slot. Nothing runs while the app is down; a slot whose time
 * passed in that gap is not caught up by the app (D-033 lists these limits).
 *
 * Off switch: revert and deploy.
 */

import { readEnv } from "@/lib/env";
import {
  BACKUP_CLAIM_HEADER,
  backupDueCrons,
  claimBackupSlot,
  finishBackupClaim,
  purgeOldClaims,
} from "./cron-slots";
import { PRODUCTION_ORIGIN } from "./production-schedule";
import { schedulerWatchDisabledReason } from "./scheduler-deadman";

/** Longer than the slowest enabled route may run (sync-invoices, 300 s). */
const REQUEST_TIMEOUT_MS = 330_000;
/** Soon after boot, so a deploy near a daily hour loses little of it. */
const FIRST_CHECK_MS = 60_000;
const CHECK_EVERY_MS = 5 * 60_000;
const PURGE_EVERY_MS = 6 * 60 * 60_000;
let lastPurgeAt = 0;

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
    failure = response.ok ? null : `HTTP ${response.status}`;
    // Of the body only its status field is read, never kept or logged. A
    // route that answered "skipped" ran nothing (for example a run from an
    // earlier slot still going), so the slot is not done: a daily job's
    // claim is then tried again.
    if (failure === null && (await answeredSkipped(response))) {
      failure = "skipped";
    } else {
      await response.body?.cancel().catch(() => {});
    }
  } catch (error) {
    failure = error instanceof Error ? error.name : "unknown error";
  }
  let recorded: string | null;
  try {
    recorded = await finishBackupClaim(claimId, failure);
  } catch (error) {
    // The call was made; only its record failed. Say so, not "did not run".
    console.error(
      `[scheduler-backup] ${path}: ${failure ?? "called"}, outcome not recorded for ${claimId}`,
      error,
    );
    return;
  }
  console.log(`[scheduler-backup] ${path}: ${recorded ?? "ran"}`);
}

async function answeredSkipped(response: Response): Promise<boolean> {
  if (!response.headers.get("content-type")?.includes("application/json")) {
    return false;
  }
  try {
    const body: unknown = await response.json();
    return (
      typeof body === "object" &&
      body !== null &&
      (body as { status?: unknown }).status === "skipped"
    );
  } catch {
    return false;
  }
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
    let claimId: string | null;
    try {
      // Re-checks due-ness and earlier calls under the slot's lock.
      claimId = await claimBackupSlot(cron);
    } catch (error) {
      // One job never starves the rest.
      console.error(
        `[scheduler-backup] ${cron.path} did not run: no claim`,
        error,
      );
      continue;
    }
    if (!claimId) continue;
    fired.push(cron.path);
    await fire(cron.path, claimId, secret, send);
  }

  if (Date.now() - lastPurgeAt >= PURGE_EVERY_MS) {
    lastPurgeAt = Date.now();
    await purgeOldClaims().catch((error: unknown) => {
      console.error("[scheduler-backup] claim cleanup did not run", error);
    });
  }
  return fired;
}

let stopBackup: (() => void) | null = null;

/** Start the scheduler on the live host. Returns a stop function. */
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
