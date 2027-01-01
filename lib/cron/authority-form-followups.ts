import { runAuthorityFollowUps } from "@/lib/authority-forms/auto-send";
import type { CronJobResult } from "./runner";

/**
 * Authority-form follow-ups — founder ruling 17/12/2026. Hourly.
 *
 *  1. Sends the introduction and authority form for any new job an intake
 *     path didn't hand over (only for businesses that switched it on).
 *  2. Reminds clients who haven't signed (every 24 hours, at most 3 times) and
 *     flags the office once.
 *  3. Tells the office "ready to book" once every booking rule the business
 *     switched on is met; this is how a deposit paid through any payment path
 *     (portal, Stripe, Xero sync, bank transfer recorded) is noticed.
 *
 * Idempotency: one AuthorityAutoSend row per job (unique reportId); reminders
 * and the office flag are claimed with conditional updates; the ready-to-book
 * notice is claimed on readyToBookNotifiedAt and keyed per user (onceId).
 */
export async function runAuthorityFormFollowUps(): Promise<CronJobResult> {
  const result = await runAuthorityFollowUps();
  return {
    itemsProcessed: result.sent + result.reminded + result.ready,
    metadata: result,
  };
}
