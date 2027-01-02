import { NextRequest, NextResponse } from "next/server";
import { resendUnsentEndedNotices } from "@/lib/billing/subscription-notice";
import { resendUnsentReceipts } from "@/lib/billing/subscription-receipt";
import { verifyCronAuth } from "@/lib/cron/auth";
import { gateScheduledCall } from "@/lib/cron/cron-slots";
import { runCronJob } from "@/lib/cron/runner";
import { retryFailedEvents } from "@/lib/jobs/webhook-queue";

export const dynamic = "force-dynamic";

/**
 * GET /api/cron/retry-failed-webhooks — Auto-retry FAILED webhook events.
 *
 * RA-6974: processXeroWebhookBatch (and the other provider processors) mark
 * a webhook event FAILED on first error with nothing to bring it back to
 * PENDING — retryFailedEvents existed but had zero callers, so a transient
 * failure (e.g. a momentary Xero API blip) permanently stopped that event
 * being reconciled. This regressed the old generic processor's behaviour of
 * retrying transient failures up to 5x with backoff.
 *
 * Bounded by WEBHOOK_MAX_RETRIES via retryCount (see retryFailedEvents) so a
 * permanently-broken event does not retry forever.
 *
 * Runs every 30 minutes (vercel.json) so a Xero event reset here is picked
 * up by the next sync-xero-payments poll (see that route for its timing).
 *
 * RA-8705: it also sends again the "plan ended" emails proven not to have gone
 * out (lib/billing/subscription-notice.ts owns that rule).
 */
export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;
  const refused = await gateScheduledCall(request, "retry-failed-webhooks");
  if (refused) return refused;

  const result = await runCronJob("retry-failed-webhooks", async () => {
    // RA-8481 — retryFailedEvents defaults to WEBHOOK_MAX_RETRIES, the one
    // bound shared with the reclaim and the drains; do not pass another.
    // Each part runs whether or not the one before it did.
    const failures: unknown[] = [];
    const run = (part: () => Promise<number>) =>
      part().catch((error) => {
        failures.push(error);
        return 0;
      });
    const webhookEvents = await run(() => retryFailedEvents());
    // RA-8705: the "plan ended" emails that did not go out.
    const endedEmails = await run(() => resendUnsentEndedNotices());
    // The same for the receipt of a plan that has started.
    const receipts = await run(() => resendUnsentReceipts());
    if (failures.length > 0) throw failures[0];
    return {
      itemsProcessed: webhookEvents + endedEmails + receipts,
      metadata: { webhookEvents, endedEmails, receipts },
    };
  });

  return NextResponse.json(result);
}
