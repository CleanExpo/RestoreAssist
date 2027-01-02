/** When an account's subscription began and ended, kept with the change that made it so. */
import type { Prisma, SubscriptionStatus } from "@prisma/client";
import { recordSubscriptionEvent } from "@/lib/billing/subscription-event";

const SUBSCRIBED: Array<SubscriptionStatus | null> = ["ACTIVE", "PAST_DUE"];

/** Whether a change of status is a subscription beginning, not one that catches up on a payment. */
export const begins = (before: SubscriptionStatus | null, now: SubscriptionStatus | null) =>
  now === "ACTIVE" && !SUBSCRIBED.includes(before);

/** Coming back after a subscription ended is told apart from a first one. */
export const startOf = (before: SubscriptionStatus | null) =>
  before === "CANCELED" || before === "EXPIRED" ? "SUBSCRIPTION_REACTIVATED" : "SUBSCRIPTION_ACTIVATED";

/**
 * Keeps when a subscription began, in the same commit as the change that began
 * it, and once, whichever Stripe event was the first to say so.
 */
export const recordStart = (
  db: Pick<Prisma.TransactionClient, "subscriptionEvent">,
  account: { id: string; subscriptionStatus: SubscriptionStatus | null },
  subscriptionId: string,
) =>
  recordSubscriptionEvent(
    {
      userId: account.id,
      eventType: startOf(account.subscriptionStatus),
      stripeEventId: `started:${subscriptionId}`,
      payload: { subscriptionId },
    },
    db,
  );

/**
 * Keeps a beginning or an end that is written without an entry of its own:
 * after a failed payment, or when the account is brought up to date with
 * Stripe. Once the status is written, the event that would have recorded it
 * finds nothing left to change. Call it in the same commit as that write. A
 * subscription that stopped and runs again has its start on record already, so
 * that is kept as the change it is.
 */
export async function recordStatusChange(
  db: Pick<Prisma.TransactionClient, "subscriptionEvent">,
  account: { id: string; subscriptionStatus: SubscriptionStatus | null },
  subscription: { id: string; status: string },
  now: SubscriptionStatus | null,
): Promise<void> {
  const before = account.subscriptionStatus;
  const began = begins(before, now);
  const ended = SUBSCRIBED.includes(before) && (now === "EXPIRED" || now === "CANCELED");
  if (!began && !ended) return;
  if (began && (await recordStart(db, account, subscription.id)).kind === "recorded") return;
  await recordSubscriptionEvent(
    {
      userId: account.id,
      eventType: "TIER_CHANGED",
      stripeEventId: null,
      payload: { subscriptionId: subscription.id, stripeStatus: subscription.status, previousStatus: before },
    },
    db,
  );
}
