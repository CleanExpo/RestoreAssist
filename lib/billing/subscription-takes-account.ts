import type Stripe from "stripe";
import { SubscriptionStatus } from "@prisma/client";
import { isLiveBaseSubscription } from "./live-base-subscription";

export type TakeDecision =
  /** `held` is the other subscription it takes the account from, as Stripe has it. */
  | { take: true; held?: Stripe.Subscription }
  | {
      take: false;
      reason: "incoming-not-running" | "held-running-and-not-older";
    };

/**
 * RA-8431 - the ONE rule for "may this subscription take the account?", that
 * is, become the User.subscriptionId the account's plan follows. The webhook
 * (customer.subscription.created, checkout.session.completed) and the browser
 * verify path all call it; do not write the comparison again.
 *
 * Events and checkout sessions can arrive late or be replayed, so the incoming
 * subscription may be older than the one the account holds now:
 *
 * - No subscription held, or the same one: it may take the account.
 * - A different one that is NOT running (`incomingRunning` false): the RA-8707
 *   rule. It never replaces a held subscription whose plan is still on the
 *   account (ACTIVE or PAST_DUE), and a subscription that is already over
 *   (canceled, incomplete_expired) never replaces anything.
 * - A different one that IS running: the held subscription is read from
 *   Stripe now. The held one stays when Stripe also reads it as running and it
 *   was created at the same time or later; otherwise the incoming one takes
 *   the account (re-subscribing after a cancel, or a plan change through a new
 *   checkout). The decision uses Stripe's reading, never the stored status.
 *
 * A held subscription Stripe no longer has (resource_missing) is not running.
 * Any other failed read throws: the caller writes nothing and fails, so the
 * delivery is retried.
 *
 * RA-8029: a recurring add-on's entitlement row follows the same rule
 * (fulfill-recurring-addon.ts). `isRunning` is what "running" means for the
 * held subscription: the base plan by default, or the add-on's own test.
 */
export async function maySubscriptionTakeAccount(
  account: {
    subscriptionId: string | null;
    subscriptionStatus: SubscriptionStatus | null;
  },
  incoming: Pick<Stripe.Subscription, "id" | "status" | "created">,
  incomingRunning: boolean,
  readHeld: (subscriptionId: string) => Promise<Stripe.Subscription>,
  isRunning: (held: Stripe.Subscription) => boolean = isLiveBaseSubscription,
): Promise<TakeDecision> {
  const held = account.subscriptionId;
  if (!held || held === incoming.id) return { take: true };

  if (!incomingRunning) {
    const keepsHeld =
      incoming.status === "canceled" ||
      incoming.status === "incomplete_expired" ||
      account.subscriptionStatus === SubscriptionStatus.ACTIVE ||
      account.subscriptionStatus === SubscriptionStatus.PAST_DUE;
    return keepsHeld
      ? { take: false, reason: "incoming-not-running" }
      : { take: true };
  }

  let heldNow: Stripe.Subscription;
  try {
    heldNow = await readHeld(held);
  } catch (err: unknown) {
    if (
      typeof err === "object" &&
      err !== null &&
      "code" in err &&
      (err as { code?: string }).code === "resource_missing"
    ) {
      return { take: true };
    }
    throw err;
  }
  const heldStays =
    isRunning(heldNow) &&
    (heldNow.created ?? 0) >= (incoming.created ?? 0);
  return heldStays
    ? { take: false, reason: "held-running-and-not-older" }
    : { take: true, held: heldNow };
}
