import { sendEmail } from "@/lib/email-send";
import { isEmailServiceConfigured } from "@/lib/email/resolve-platform-config";
import {
  deliverEmailOnce,
  EmailDeliveryPending,
} from "@/lib/email-delivery-ledger";
import { dailyRunSlot } from "./production-schedule";

/** The email ledger kind of the cron-watchdog operator alert. */
export const WATCHDOG_ALERT_KIND = "CRON_WATCHDOG_ALERT";

export type WatchdogAlertOutcome =
  | { alerted: true; slot: string }
  | {
      alerted: false;
      slot: string;
      reason:
        | "already-alerted-this-slot"
        | "email-not-configured"
        | "delivery-pending";
    };

/**
 * RA-8215: sends the cron-watchdog operator alert at most once per watchdog
 * slot, even when the watchdog runs twice in that slot (a retry after a
 * failed run, the hourly catch-up, a manual dispatch or the D-032 backup).
 *
 * Slot semantics (technical ruling, 11 Dec 2026): the slot is the 24-hour
 * slot that starts at cron-watchdog's scheduled UTC hour (dailyRunSlot), not
 * the UTC calendar day. The next slot may alert again.
 *
 * The once-only guarantee comes from the outbound email ledger: the key names
 * the slot, so a second claim in the same slot replays the first send instead
 * of sending. A send whose outcome is unknown (the provider gave no message
 * id) is never repeated in that slot, so a lost alert is possible and a
 * duplicate is not. When email is not configured nothing is claimed, so the
 * slot's one alert is not spent on a message that never left.
 */
export async function sendWatchdogAlertOncePerSlot({
  to,
  subject,
  html,
  now,
}: {
  to: string;
  subject: string;
  html: string;
  now: Date;
}): Promise<WatchdogAlertOutcome> {
  const slot = dailyRunSlot("cron-watchdog", now).toISOString();

  if (!isEmailServiceConfigured()) {
    console.error(
      "[cron-watchdog] email service not configured; alert NOT sent for slot",
      slot,
    );
    return { alerted: false, slot, reason: "email-not-configured" };
  }

  try {
    const { replayed } = await deliverEmailOnce({
      idempotencyKey: `cron-watchdog-alert:${slot}`,
      kind: WATCHDOG_ALERT_KIND,
      recipient: to,
      // The alert belongs to the slot, not to an address or a report body: a
      // changed CRON_ALERT_EMAIL or a different problem list in the same slot
      // is still the same one alert.
      payloadIdentity: `cron-watchdog-alert|${slot}`,
      recipientMayChange: true,
      send: () => sendEmail({ to, subject, html }),
    });
    return replayed
      ? { alerted: false, slot, reason: "already-alerted-this-slot" }
      : { alerted: true, slot };
  } catch (err) {
    if (err instanceof EmailDeliveryPending) {
      return { alerted: false, slot, reason: "delivery-pending" };
    }
    throw err;
  }
}
