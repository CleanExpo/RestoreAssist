import type { Prisma } from "@prisma/client";
import { isLicenceEnforcedNow } from "@/lib/licence/licence";
import { prisma } from "@/lib/prisma";
import { sendTrialExpiringEmail } from "@/lib/email";
import { deliverEmailOnce } from "@/lib/email-delivery-ledger";
import {
  EmailDeliveryNotAttempted,
  EmailDeliveryWithdrawn,
} from "@/lib/email-delivery-errors";
import {
  DAILY_RUN_MAX_LATENESS_MINUTES,
  dailyRunSlot,
} from "./production-schedule";
import type { CronJobResult } from "./runner";

export type SendTrialRemindersOptions = {
  /**
   * Count in-window TRIAL users without sending mail or writing
   * trialReminderSentAt. Used by the production dry-run scheduler
   * (RA-7597) so an operator can prove the job reads the live DB.
   */
  dryRun?: boolean;
};

/**
 * Trial expiry reminder cron handler.
 *
 * Finds users whose free trial expires in the near future and emails them
 * so they can upgrade before losing access. Runs daily — sends once per
 * user per window (tracked via trialReminderSentAt column to avoid
 * spamming if the cron double-fires or misfires after a retry).
 *
 * Two windows:
 *  - 3-day reminder  ("plan your upgrade")
 *  - 1-day reminder  ("last chance")
 *
 * Closes RA-1240 — the biggest TRIAL → PAID conversion leak identified
 * in the overnight customer-journey audit.
 */

// RA-1364 — the old implementation used a ±12h window centred on
// `now + days*24h` (UTC). That missed AU users whose trialEndsAt fell
// more than 12h after the cron's target instant, because the window
// closed before the user's actual expiry. Example: cron at 08:00 UTC
// with a user whose trialEndsAt is 23:00 UTC on the target day → 15h
// after target → outside ±12h window → no email ever sent.
//
// Fix: switch to a FORWARD-LOOKING 24h window sized to match the cron's
// daily cadence, so adjacent runs cover the full timeline without gaps:
//   1-day:  [now,         now + 24h]
//   3-day:  [now + 2d,    now + 3d]
// Any TZ / DST drift is absorbed by the aligned 24h window.
//
// WS3 / RA-7597 names these "day-3 / day-10 / day-14" trial emails. This
// handler is the single daily job that owns that cadence. 3-day and 1-day
// remaining are the shipped windows (1-day is the last-chance mail near
// day 14 of a 15-day trial).
type Window = { daysStart: number; daysEnd: number; label: "3-day" | "1-day" };
const WINDOWS: Window[] = [
  { daysStart: 2, daysEnd: 3, label: "3-day" },
  { daysStart: 0, daysEnd: 1, label: "1-day" },
];

// RA-1363 — any cron fire within this many ms of a previously-recorded
// send for the same (user, window) is treated as a duplicate and skipped.
// 20h covers both retry-after-timeout (minutes) and overlapping daily
// invocations; shorter than 24h so we don't swallow the NEXT day's fire
// if the cron is late.
const IDEMPOTENCY_WINDOW_MS = 20 * 60 * 60 * 1000;

function alreadySentRecently(
  stored: Record<string, string> | null,
  label: Window["label"],
  now: Date,
): boolean {
  const lastIso = stored?.[label];
  if (!lastIso) return false;
  const last = Date.parse(lastIso);
  return Number.isFinite(last) && now.getTime() - last < IDEMPOTENCY_WINDOW_MS;
}

export async function sendTrialReminders(
  options: SendTrialRemindersOptions = {},
): Promise<CronJobResult> {
  // A client's own server has a licence, not a trial or a plan to buy.
  if (isLicenceEnforcedNow()) {
    return { itemsProcessed: 0, metadata: { skipped: "own server" } };
  }
  const dryRun = options.dryRun === true;
  const now = new Date();
  const baseUrl = process.env.NEXTAUTH_URL ?? "https://restoreassist.app";
  const subscribeUrl = `${baseUrl}/dashboard/pricing?utm_source=trial-reminder`;
  let totalSent = 0;
  const perWindow: Record<string, number> = {};

  // RA-8215: anchor each window to the daily slot, so a run that starts late
  // (a dropped schedule line caught up by the hourly tick) meets the previous
  // run's window with no gap:
  //  - a window opens at slot + daysStart, never before now (a trial that has
  //    ended gets no reminder);
  //  - a window closes at now + daysEnd. The one-day window also looks
  //    DAILY_RUN_MAX_LATENESS_MINUTES further ahead, because a trial ending
  //    before tomorrow's run starts can be reached only today. It stops where
  //    the three-day window opens; windows are half-open, so no trial is
  //    in both.
  // Overlap with the previous run is stopped by the 20-hour guard and the
  // email ledger key (user, trial end, window).
  const dayMs = 24 * 60 * 60 * 1000;
  const slot = dailyRunSlot("trial-reminders", now);
  const lookAheadMs = DAILY_RUN_MAX_LATENESS_MINUTES * 60_000;
  const nextWindowStart = Math.min(
    ...WINDOWS.filter((w) => w.daysStart > 0).map(
      (w) => slot.getTime() + w.daysStart * dayMs,
    ),
  );

  for (const win of WINDOWS) {
    const from = new Date(
      Math.max(now.getTime(), slot.getTime() + win.daysStart * dayMs),
    );
    const to = new Date(
      win.daysStart === 0
        ? Math.min(now.getTime() + win.daysEnd * dayMs + lookAheadMs, nextWindowStart)
        : now.getTime() + win.daysEnd * dayMs,
    );

    const inThisTrial = {
      subscriptionStatus: "TRIAL",
      // Founding Trial businesses get their own notices (lib/founding-trial),
      // and may have turned those off. Asked in this same query, so there is
      // no second read that could fail and hold everyone's reminders.
      ownedOrganizations: { none: { foundingTrial: { is: { closedAt: null } } } },
    } satisfies Prisma.UserWhereInput;
    const candidates = await prisma.user.findMany({
      where: {
        ...inThisTrial,
        // RA-8215: half-open [from, to). Windows that touch (the one-day
        // window's end and the three-day window's start, or one run's end
        // and the next run's start) can then never both select a trial.
        trialEndsAt: { gte: from, lt: to },
      },
      select: {
        id: true,
        email: true,
        name: true,
        trialEndsAt: true,
        // RA-1363: stored idempotency record. Shape:
        //   { "3-day": "<ISO>", "1-day": "<ISO>" }
        trialReminderSentAt: true,
      },
      take: 1000, // CLAUDE.md rule 4
    });

    let sentInWindow = 0;
    let skippedDuplicate = 0;

    for (const user of candidates) {
      if (!user.email || !user.trialEndsAt) continue;

      // RA-1363: short-circuit if we already sent this window's reminder recently.
      const stored =
        (user.trialReminderSentAt as Record<string, string> | null) ?? null;
      if (alreadySentRecently(stored, win.label, now)) {
        skippedDuplicate++;
        continue;
      }

      if (dryRun) {
        sentInWindow++;
        continue;
      }

      const msLeft = user.trialEndsAt.getTime() - now.getTime();
      const daysRemaining = Math.max(
        1,
        Math.ceil(msLeft / (24 * 60 * 60 * 1000)),
      );

      try {
        // The list was read before every email ahead of this one was sent. Since
        // then they may have paid, been given a longer trial or changed address.
        const stillInTrial = () =>
          prisma.user.findFirst({
            where: { ...inThisTrial, id: user.id, trialEndsAt: user.trialEndsAt },
            select: { email: true, name: true },
          });
        const trialEnd = user.trialEndsAt.toISOString();
        let sent = false;
        for (let look = 1; !sent; look++) {
          const current = await stillInTrial();
          if (!current?.email) break;
          try {
            await deliverEmailOnce({
              idempotencyKey: `trial:${user.id}:${trialEnd}:${win.label}`,
              kind: `TRIAL_${win.label}`,
              recipient: current.email,
              payloadIdentity: `${user.id}|${trialEnd}|${win.label}|${subscribeUrl}`,
              // The reminder belongs to the account, so a corrected address may
              // receive one that was never sent.
              recipientMayChange: true,
              send: async () => {
                // The last look before it leaves, once the ledger has claimed it.
                const latest = await stillInTrial().catch((err) => {
                  throw new EmailDeliveryNotAttempted(
                    `Could not check the trial before sending: ${err instanceof Error ? err.message : "unknown"}`,
                  );
                });
                if (latest?.email !== current.email) {
                  throw new EmailDeliveryWithdrawn("their trial or address has changed");
                }
                return sendTrialExpiringEmail({
                  recipientEmail: current.email,
                  recipientName: current.name ?? "there",
                  daysRemaining,
                  subscribeUrl,
                });
              },
            });
            sent = true;
          } catch (err) {
            // Look again: they may only have a new address.
            if (!(err instanceof EmailDeliveryWithdrawn) || look === 3) throw err;
          }
        }
        if (!sent) continue;
        sentInWindow++;

        // RA-1363: record the send BEFORE the next iteration so a crash between
        // sends still prevents the same user being re-emailed on cron retry.
        const next = { ...(stored ?? {}), [win.label]: now.toISOString() };
        await prisma.user.update({
          where: { id: user.id },
          data: { trialReminderSentAt: next },
        });
      } catch (err) {
        console.error(
          `[cron/trial-reminders] Failed to send ${win.label} reminder to user ${user.id}:`,
          err,
        );
        // Continue — one send failure shouldn't abort the whole run.
        // We deliberately do NOT write trialReminderSentAt on failure so the
        // next cron run will retry (with the 20h guard still enforcing that
        // retries don't pile up within the same cron day).
      }
    }

    if (skippedDuplicate > 0) {
      perWindow[`${win.label}_skipped_duplicate`] = skippedDuplicate;
    }

    perWindow[win.label] = sentInWindow;
    totalSent += sentInWindow;
  }

  return {
    itemsProcessed: dryRun ? 0 : totalSent,
    metadata: {
      ...(dryRun ? { dryRun: true } : {}),
      windows: perWindow,
    },
  };
}
