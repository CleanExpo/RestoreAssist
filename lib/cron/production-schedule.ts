/**
 * RA-7645 / D-027 — which cron routes run on the live site, and how often.
 *
 * vercel.json is read only by the Vercel sandbox project (D-024). The live
 * DigitalOcean app has no platform scheduler, so
 * `.github/workflows/cron-production.yml` calls
 * https://restoreassist.app/api/cron/<path> with CRON_SECRET, driven by this
 * file through `scripts/ci/trigger-production-crons.mjs`.
 *
 * Since D-033 the live app is the primary caller: every five minutes it fires
 * the due jobs of this list itself (lib/cron/scheduler-backup.ts). The GitHub
 * workflow stays as the backup caller, and lib/cron/cron-slots.ts stops the
 * two running one slot twice.
 *
 * Every directory under app/api/cron is in exactly one list below; the
 * coverage test fails otherwise. A route that production does not run says
 * why in PRODUCTION_EXCLUDED.
 *
 * Cadence:
 *  - every15 / every30 / hourly run on the workflow's quarter-hour tick
 *    (PRODUCTION_TICK_SCHEDULE). The slot is the quarter-hour the tick started
 *    in (UTC), so a late tick still counts once and a job never runs more
 *    often than its cadence.
 *  - daily@HH runs from the workflow's own `11 HH * * *` schedule entry
 *    (GitHub passes it as github.event.schedule). Its slot is the latest
 *    HH:00 UTC at or before now (dailySlotStart), and runCronJob runs a daily
 *    job at most once per slot, whoever calls it.
 *  - RA-8215: GitHub drops schedule lines, most often at :00. Every minute
 *    here is off the hour, and the first tick of each hour also calls each
 *    daily job whose slot started DAILY_CATCH_UP_AFTER_MINUTES or more ago
 *    (dailyCatchUpCrons). A job that already ran this slot answers "skipped";
 *    a job whose line was dropped runs once, for today, never for past days.
 *    The live app (D-033) fires a daily job from its hour, if nothing has.
 *  - A manual dispatch may name one daily job (the workflow's `job` input);
 *    see manualDailyCron.
 *
 * Idempotency at these cadences (checked for RA-7645):
 *  - sync-xero-payments, retry-failed-webhooks, sync-invoices, cron-watchdog,
 *    trial-reminders, winback, pricing-setup-reminders: runCronJob refuses a
 *    second run while one is still going. Xero rows are claimed atomically;
 *    retries stop at 5 attempts; invoice sync re-queues by status.
 *  - every daily job (RA-8215): runCronJob also refuses a second run in the
 *    same daily slot once a run is going or has completed. A failed run may
 *    be retried; the per-customer guards below stop a repeat email.
 *  - trial-reminders: 20-hour per-user guard plus the email ledger key
 *    (user, trial end, window). No window starts before "now", so a lapsed
 *    trial is never selected. Windows are anchored to the daily slot
 *    (dailyRunSlot), so a late run leaves no gap (RA-8215).
 *  - winback: email ledger key per expiry; the window is the day 30 days
 *    after expiry, opened at the daily slot so a late run leaves no gap.
 *  - readings-due: once per person per job per run day (an existing
 *    notification for the same job since the run's day start is not resent).
 *  - pricing-setup-reminders: once per owner (pricingReminderSentAt), off
 *    unless PRICING_REMINDER_ENABLED is "true", lapsed trials skipped.
 *  - founding-trial: email ledger key per business and notice; what is due is
 *    worked out from what was sent, so a late or missed run is caught up.
 *  - founding-trial-owed: the same ledger keys, for the last-chance notice and
 *    the founder's email only.
 *  - storage-mirror: jobs are locked by a conditional update before work.
 *  - storage-mirror-recovery: only FAILED jobs at 5+ attempts, once each (the
 *    flip to DEAD_LETTER is conditional, so two passes at once notify once).
 *
 * This file is imported by plain Node (the workflow runs the .mjs trigger on
 * the pinned Node 22, which strips types), so keep it erasable TypeScript:
 * no imports, no enums, no namespaces.
 */

export const PRODUCTION_ORIGIN = "https://restoreassist.app";

/**
 * The workflow's quarter-hour tick. Off :00/:15/:30/:45, where GitHub's
 * scheduler is busiest and drops the most runs (RA-8215). Each minute stays
 * inside its own quarter-hour, so the tick's slot arithmetic is unchanged.
 */
export const PRODUCTION_TICK_SCHEDULE = "7,23,37,53 * * * *";

/** The minute past HH at which each daily schedule line fires. */
export const DAILY_SCHEDULE_MINUTE = 11;

/**
 * A tick catches up a daily job only once its slot is this old, so the
 * job's own schedule line runs it first in the normal case.
 */
export const DAILY_CATCH_UP_AFTER_MINUTES = 60;

export type DailyHour =
  | "00" | "01" | "02" | "03" | "04" | "05" | "06" | "07" | "08" | "09"
  | "10" | "11" | "12" | "13" | "14" | "15" | "16" | "17" | "18" | "19"
  | "20" | "21" | "22" | "23";

export type ProductionCadence = "every15" | "every30" | "hourly" | `daily@${DailyHour}`;

export interface ProductionCron {
  /** Directory under app/api/cron. */
  readonly path: string;
  readonly cadence: ProductionCadence;
  /** The route honours ?dryRun=1 (counts, sends nothing, writes nothing). */
  readonly supportsDryRun?: boolean;
}

export interface ExcludedCron {
  readonly path: string;
  readonly reason: string;
}

/** Wave 1. vercel.json cadence in brackets where it differs. */
export const PRODUCTION_ENABLED: readonly ProductionCron[] = [
  { path: "sync-xero-payments", cadence: "every15" },
  { path: "retry-failed-webhooks", cadence: "every30" },
  { path: "sync-invoices", cadence: "hourly" },
  // vercel.json */10; 15 minutes is the tick's resolution.
  { path: "storage-mirror", cadence: "every15" },
  { path: "storage-mirror-recovery", cadence: "every15" },
  // vercel.json 20:50 UTC.
  { path: "cron-watchdog", cadence: "daily@20" },
  { path: "trial-reminders", cadence: "daily@22", supportsDryRun: true },
  { path: "founding-trial", cadence: "daily@22", supportsDryRun: true },
  { path: "founding-trial-owed", cadence: "hourly", supportsDryRun: true },
  { path: "winback", cadence: "daily@23" },
  { path: "pricing-setup-reminders", cadence: "daily@19" },
  // 02:00 UTC (12:00 AEST): a drying job with no readings by midday is nudged
  // while the technician can still take them that day.
  { path: "readings-due", cadence: "daily@02", supportsDryRun: true },
];

export const PRODUCTION_EXCLUDED: readonly ExcludedCron[] = [
  { path: "process-emails", reason: "no producer: no app code creates ScheduledEmail rows for it to send" },
  { path: "advance-workflows", reason: "requires founder enablement: the executor has no subscription gate (G1 is route-local), so enable only after 1d-iii; run the dry-run count first; see durable-agents spec §5" },
  { path: "provision-tenant-db", reason: "its only producer (/api/onboarding/database) is off unless TENANT_DATABASE_PROVISIONING_ENABLED is true (pilot only)" },
  { path: "sync-qbo-myob-payments", reason: "QuickBooks and MYOB credentials are absent in production (22/09 audit), so no integration can connect" },
  { path: "cleanup-expired-files", reason: "its TTL list includes the \"attachment\" tag; automated deletion needs D-017 retention sign-off first" },
  { path: "cleanup", reason: "wave 2: deletes old logs, tokens and security events; review against live data before enabling" },
  { path: "media-cleanup", reason: "wave 2: retries failed deletes of invite headshots; review before enabling" },
  { path: "reconcile-stripe", reason: "review before enabling: it downgrades live subscriptions that Stripe reports cancelled" },
  { path: "dead-letter-review", reason: "wave 2: re-queues dead-letter tasks; review what the live dead-letter queue holds first; the executor has no subscription gate (G1 is route-local), so enable only after 1d-iii" },
  { path: "backfill-progress", reason: "wave 2: writes inferred ClaimProgress rows for existing reports; needs a live-data review" },
  { path: "google-token-refresh", reason: "wave 2: refreshes every stored Google token weekly; review before enabling" },
  { path: "dr-nrpg-liveness", reason: "wave 2: can mark DR-NRPG integrations inactive after auth failures; review before enabling" },
  { path: "prune-webhook-events", reason: "wave 2: deletes webhook and sync audit rows past 90/180 days; needs retention sign-off (D-017)" },
  { path: "pulse-digest", reason: "wave 2: sends client-facing drying digests and Code of Practice updates; review before enabling" },
  { path: "override-governance", reason: "wave 2: monthly board roll-up only, nothing customer-facing depends on it yet" },
  { path: "sync-ascora-historical", reason: "operator-run: fired on demand by trigger-ascora-sync.yml, not on a schedule" },
  { path: "sync-ascora-labour", reason: "operator-run: fired on demand by trigger-ascora-sync.yml, not on a schedule" },
  { path: "storage-restore", reason: "wave 2: drains the restore queue; not in the approved wave-1 list, review before enabling" },
  { path: "board-meeting", reason: "internal agent cron, pruned in 37221517; not scheduled anywhere" },
  { path: "brand-ambassador", reason: "internal agent cron, pruned in 37221517; not scheduled anywhere" },
  { path: "design-system-onboarding", reason: "internal agent cron, pruned in 37221517; not scheduled anywhere" },
  { path: "scout", reason: "internal agent cron, pruned in 37221517; not scheduled anywhere" },
  { path: "ingest-standards", reason: "operator-invoked with its own STANDARDS_INGEST_TOKEN; not a scheduled job" },
];

/** The UTC hour of a daily cadence; null for a tick cadence. */
export function dailyHour(cadence: ProductionCadence): number | null {
  const match = /^daily@(\d{2})$/.exec(cadence);
  return match ? Number(match[1]) : null;
}

/** The cron expression the workflow uses for a daily cadence, e.g. "11 22 * * *". */
export function dailySchedule(cadence: ProductionCadence): string | null {
  const hour = dailyHour(cadence);
  return hour === null ? null : `${DAILY_SCHEDULE_MINUTE} ${hour} * * *`;
}

/**
 * The slot a daily job is in at `now`: the latest HH:00 UTC at or before now.
 * Null for a tick cadence. A daily job runs at most once per slot
 * (lib/cron/runner.ts), and the backup claims by the same slot.
 *
 * Slot semantics (RA-8215 technical ruling, 11 Dec 2026): for a daily job,
 * "the same day" means this 24-hour slot, which starts at the job's scheduled
 * UTC hour. It does NOT mean the UTC calendar day. For winback (daily@23) the
 * slot that starts at 23:00 UTC runs until 23:00 UTC the next day, so a run
 * at 00:07 UTC belongs to the slot that began the evening before. That keeps
 * the catch-up for a missed 23:00 UTC winback after midnight. It also means a
 * manual run before the job's hour counts for the previous slot.
 */
export function dailySlotStart(cadence: ProductionCadence, now: Date): Date | null {
  const hour = dailyHour(cadence);
  if (hour === null) return null;
  const slot = new Date(now);
  slot.setUTCHours(hour, 0, 0, 0);
  if (slot > now) slot.setUTCDate(slot.getUTCDate() - 1);
  return slot;
}

/**
 * RA-8215 — how late a daily run may start after its slot and still leave no
 * customer uncovered. The schedule line fires at HH:11; when GitHub drops it,
 * the first hourly tick at least DAILY_CATCH_UP_AFTER_MINUTES after HH:00
 * runs it, by about HH+2:07. Three hours leaves margin. A window that must
 * reach the next run (the one-day trial reminder) looks this much further
 * ahead; the per-customer email ledger stops the overlap sending twice.
 */
export const DAILY_RUN_MAX_LATENESS_MINUTES = 180;

/**
 * The slot a daily job's run belongs to at `now`. A handler anchors its
 * selection window to this rather than to `now`, so a run that starts late
 * still meets the previous day's window with no gap. Falls back to `now` for
 * a path that is not an enabled daily job (a sandbox-only run).
 */
export function dailyRunSlot(path: string, now: Date): Date {
  const cadence = dailyCadenceOf(path);
  return (cadence && dailySlotStart(cadence, now)) || now;
}

/** The enabled daily jobs, in manifest order. */
export function dailyProductionCrons(): ProductionCron[] {
  return PRODUCTION_ENABLED.filter((c) => dailyHour(c.cadence) !== null);
}

/** The cadence of an enabled daily job, or null for anything else. */
export function dailyCadenceOf(path: string): ProductionCadence | null {
  return dailyProductionCrons().find((c) => c.path === path)?.cadence ?? null;
}

/** The value of the workflow's `job` input that means "no named job: run a tick". */
export const MANUAL_JOB_NONE = "none";

export type ManualJobResult =
  | { ok: true; job: ProductionCron | null }
  | { ok: false; error: string };

/**
 * The daily job a manual dispatch names. Empty or "none" names no job. Any
 * other value must be an enabled daily job; a manual run can never name a
 * tick job or an excluded route.
 */
export function manualDailyCron(name: string | undefined): ManualJobResult {
  const value = (name ?? "").trim();
  if (value === "" || value === MANUAL_JOB_NONE) return { ok: true, job: null };
  const job = dailyProductionCrons().find((c) => c.path === value);
  if (!job) {
    return {
      ok: false,
      error: `unknown job "${value}": a manual run may name only ${dailyProductionCrons()
        .map((c) => c.path)
        .join(", ")}`,
    };
  }
  return { ok: true, job };
}

/**
 * RA-8215 — the daily jobs a tick starting at `now` calls to catch up a
 * dropped schedule line. Only the first tick of each hour, and only jobs whose
 * slot started DAILY_CATCH_UP_AFTER_MINUTES or more ago. The route runs the
 * job only if this slot has no run yet, so a job that ran answers "skipped".
 */
export function dailyCatchUpCrons(now: Date): ProductionCron[] {
  if (Math.floor(now.getUTCMinutes() / 15) !== 0) return [];
  const cutoff = now.getTime() - DAILY_CATCH_UP_AFTER_MINUTES * 60_000;
  return dailyProductionCrons().filter((c) => {
    const slot = dailySlotStart(c.cadence, now);
    return slot !== null && slot.getTime() <= cutoff;
  });
}

/** Every schedule entry cron-production.yml must carry: the tick plus one per daily hour. */
export function productionWorkflowSchedules(): string[] {
  const daily = PRODUCTION_ENABLED.map((c) => dailySchedule(c.cadence)).filter(
    (s): s is string => s !== null,
  );
  return [PRODUCTION_TICK_SCHEDULE, ...new Set(daily)];
}

function dueOnTick(cadence: ProductionCadence, now: Date): boolean {
  const slot = Math.floor((now.getUTCHours() * 60 + now.getUTCMinutes()) / 15);
  if (cadence === "every15") return true;
  if (cadence === "every30") return slot % 2 === 0;
  if (cadence === "hourly") return slot % 4 === 0;
  return false;
}

export type DueResult =
  | { ok: true; jobs: ProductionCron[] }
  | { ok: false; error: string };

/**
 * The jobs to fire for one workflow run. `eventSchedule` is
 * github.event.schedule: empty on a manual run, which is treated as a tick.
 */
export function dueProductionCrons(
  eventSchedule: string | undefined,
  now: Date,
): DueResult {
  const schedule = (eventSchedule ?? "").trim();
  if (schedule === "" || schedule === PRODUCTION_TICK_SCHEDULE) {
    return { ok: true, jobs: PRODUCTION_ENABLED.filter((c) => dueOnTick(c.cadence, now)) };
  }
  const daily = PRODUCTION_ENABLED.filter((c) => dailySchedule(c.cadence) === schedule);
  if (daily.length === 0) {
    return {
      ok: false,
      error: `unknown schedule "${schedule}": cron-production.yml and lib/cron/production-schedule.ts disagree`,
    };
  }
  return { ok: true, jobs: daily };
}
