import type Stripe from "stripe";
import { PRICING_CONFIG } from "@/lib/pricing";
import {
  getRecurringAddon,
  getRecurringAddonBySubscriptionType,
  type RecurringAddonDescriptor,
} from "./addon-registry";
import { subscriptionStatusFromStripe } from "./stripe-status";

type Stamped = { metadata?: Stripe.Metadata | null };
type Item = Stamped & { price?: (Stamped & { id?: string; product?: unknown }) | null };

const addonNamedOn = (thing: unknown) => {
  const sku = (thing as Stamped | null | undefined)?.metadata?.sku;
  return sku ? getRecurringAddon(sku) : undefined;
};
const placesOf = (item: Item) => [item, item.price, item.price?.product];

const isBaseItem = (item: Item) => item.price?.id === PRICING_CONFIG.prices.monthly;

/** Checkout names the add-on on the subscription and on the product it sells. */
const isAddonItem = (item: Item) =>
  !isBaseItem(item) && placesOf(item).some(addonNamedOn);

/** The line of a subscription that is the plan, wherever it stands in the list. */
export function planItem<I extends Item>(
  sub: { items?: { data?: I[] } | null } | null | undefined,
): I | undefined {
  const items = sub?.items?.data ?? [];
  return items.find(isBaseItem) ?? items.find((item) => item.price?.id && !isAddonItem(item));
}

/**
 * Products a subscription gives only by id, when nothing else on it says
 * whether it is a plan or an add-on.
 */
export function unreadProducts(sub: Parameters<typeof isAddonSubscription>[0]): string[] {
  const items = sub.items?.data ?? [];
  if (addonOf(sub) || items.some(isBaseItem)) return [];
  return items.flatMap(({ price }) => (typeof price?.product === "string" ? [price.product] : []));
}

/** An add-on is paid for on a subscription of its own. It is never the plan. */
export function isAddonSubscription(
  sub: Stamped & { items?: { data?: Item[] } | null },
): boolean {
  const type = sub.metadata?.type;
  if ((type && getRecurringAddonBySubscriptionType(type)) || addonNamedOn(sub)) return true;
  const items = sub.items?.data ?? [];
  if (items.some(isBaseItem)) return false;
  // The app gives a type only to add-ons. One it doesn't know is still no plan.
  return Boolean(type) || (items.length > 0 && items.every(isAddonItem));
}

/**
 * Which add-on a subscription is for: by its type, its SKU, or the SKU on what
 * it sells. Undefined for a plan, and for an add-on that doesn't say.
 */
export function addonOf(
  sub: Stamped & { items?: { data?: Item[] } | null },
): RecurringAddonDescriptor | undefined {
  if (!isAddonSubscription(sub)) return undefined;
  return (
    getRecurringAddonBySubscriptionType(sub.metadata?.type ?? "") ??
    [sub, ...(sub.items?.data ?? []).flatMap(placesOf)].map(addonNamedOn).find(Boolean)
  );
}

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
  // One that can't be read in full (no plan line) is not known to be a plan.
  if (isAddonSubscription(sub) || !planItem(sub)) return false;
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
  return !isAddonSubscription(sub) && (sub.items?.data ?? []).some(isBaseItem);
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
  /** When Stripe ended it. */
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

/**
 * May this subscription be recorded against the account? One that names its
 * owner goes by that. One that names nobody must be billed to the account's
 * own Stripe customer, when the account has one.
 */
export function isForAccount(
  subscription: Pick<HeldSubscription, "metadata" | "customer">,
  account: { id: string; stripeCustomerId: string | null },
): boolean {
  const owner = subscription.metadata?.userId;
  if (owner) return owner === account.id;
  const customer =
    typeof subscription.customer === "string" ? subscription.customer : subscription.customer?.id;
  return !customer || !account.stripeCustomerId || customer === account.stripeCustomerId;
}

/** What the success page and its checks call the plan. */
export const planNameOf = (sub: Stripe.Subscription): string =>
  planItem(sub)?.price?.recurring?.interval === "year" ? "Yearly Plan" : "Monthly Plan";

/**
 * The plan name to keep on the account. The month's allowance goes by it
 * (lib/report-limits.ts), so it is the plan's own name, which the billing
 * interval gives, and not what the product happens to be called. Only a price
 * with no such interval falls back to the product's name or the nickname.
 * Null when Stripe gives none of these: leave subscriptionPlan as it is.
 */
export function planNameFromStripe(
  subscription: Stripe.Subscription,
): string | null {
  const item = planItem(subscription);
  if (!item) return null;
  const price = item.price;
  if (!price) return null;

  const interval = price.recurring?.interval;
  if (interval === "month") return "Monthly Plan";
  if (interval === "year") return "Yearly Plan";

  const product = price.product;
  if (product && typeof product === "object" && "name" in product) {
    return (product as Stripe.Product).name ?? null;
  }

  return price.nickname || null;
}
