import type Stripe from "stripe";
import { PRICING_CONFIG } from "@/lib/pricing";
import { subscriptionStatusFromStripe } from "./stripe-status";

/**
 * May this Stripe subscription activate the account's base plan from the
 * browser success path (verify-subscription, check-active-subscription)?
 *
 * "active" keeps its existing meaning. "trialing" is admitted ONLY for the base
 * $99 plan: a Founding Trial customer who subscribes early is trialing until
 * day 60 (create-checkout-session trial_end). A trialing add-on must never be
 * recorded as the plan — the webhook routes add-ons to entitlements instead
 * (app/api/webhooks/stripe/route.ts applyRecurringAddonSubscription).
 */
export function isLiveBaseSubscription(sub: Stripe.Subscription): boolean {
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
