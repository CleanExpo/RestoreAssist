import type Stripe from "stripe";
import { PRICING_CONFIG } from "@/lib/pricing";
import { subscriptionStatusFromStripe } from "./stripe-status";

/**
 * May this Stripe subscription activate the account's base plan from the
 * browser success path (verify-subscription, check-active-subscription)?
 *
 * "active" keeps its existing meaning, for a plan. "trialing" is admitted ONLY for the base
 * $99 plan: a Founding Trial customer who subscribes early is trialing until
 * day 90 (create-checkout-session trial_end). A trialing add-on must never be
 * recorded as the plan — the webhook routes add-ons to entitlements instead
 * (app/api/webhooks/stripe/route.ts applyRecurringAddonSubscription).
 */
export function isLiveBaseSubscription(sub: Stripe.Subscription): boolean {
  // Checkout stamps an add-on with what it is; a plan carries no stamp.
  if (sub.metadata?.type) return false;
  // RA-8431: the rule lives in the one owner; this is its "is it ACTIVE" view.
  return subscriptionStatusFromStripe(sub) === "ACTIVE";
}

/**
 * RA-8713 — positive proof that a subscription is the base plan: it carries no
 * add-on marker (`metadata.type`, stamped on every add-on at checkout) and one
 * of its items is on the base plan price. This is an allow-list: a
 * subscription that cannot be read in full (no items) is not proven.
 */
export function isBasePlanSubscription(sub: {
  metadata?: Stripe.Metadata | null;
  items?: { data?: Array<{ price?: { id?: string } | null }> } | null;
}): boolean {
  if (sub.metadata?.type) return false;
  return (sub.items?.data ?? []).some(
    (item) => item.price?.id === PRICING_CONFIG.prices.monthly,
  );
}

/** The account fields the holder rule reads. */
export type HolderAccount = {
  id: string;
  subscriptionId: string | null;
  stripeCustomerId: string | null;
};

/** The subscription fields the holder rule reads; Stripe's object fits it. */
export type HeldSubscription = {
  id: string;
  metadata?: Stripe.Metadata | null;
  items?: { data?: Array<{ price?: { id?: string } | null }> } | null;
  customer?: string | { id: string } | null;
  status?: Stripe.Subscription.Status;
  ended_at?: number | null;
};

/**
 * RA-8707 / RA-8713 / RA-8708 - THE one rule for "does this account hold this
 * Stripe subscription?". It decides both whether a Stripe event may change the
 * account (end its plan, cancel the subscription on a refund) and whether the
 * account may be told about it, so the two can never disagree. Allow-list:
 * - a subscription that names another user (metadata.userId) is never theirs;
 * - an id on file: only when it IS this subscription;
 * - no id on file (RA-6939: the id was never saved): only a subscription
 *   proven to be the base plan that also names this account or belongs to
 *   its Stripe customer. An add-on, an unreadable subscription or someone
 *   else's plan is a no.
 *   Once Stripe has deleted the subscription it names no owner, customer or
 *   price; `recordedHolderId` is then the account a durable record proves this
 *   rule already accepted for this subscription (the owed "plan ended" row,
 *   bound to the account by its hash). Only that account is accepted.
 */
export function isProvenHolder(
  account: HolderAccount,
  subscription: HeldSubscription,
  recordedHolderId: string | null = null,
): boolean {
  if (!ownerAllows(subscription, account.id)) return false;
  if (account.subscriptionId) return account.subscriptionId === subscription.id;
  if (recordedHolderId !== null) return recordedHolderId === account.id;
  if (!isBasePlanSubscription(subscription)) return false;
  const customer =
    typeof subscription.customer === "string"
      ? subscription.customer
      : (subscription.customer?.id ?? null);
  return (
    subscription.metadata?.userId === account.id ||
    (!!account.stripeCustomerId && customer === account.stripeCustomerId)
  );
}

/**
 * A Stripe object (customer, subscription, session) may name its owner in
 * metadata.userId (create-checkout-session sets it). One that names another
 * user is never applied to this one; one that names nobody may be.
 */
export function ownerAllows(
  obj: { metadata?: Stripe.Metadata | null } | null | undefined,
  userId: string,
): boolean {
  const owner = obj?.metadata?.userId;
  return !owner || owner === userId;
}
