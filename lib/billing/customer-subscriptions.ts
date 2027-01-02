import type Stripe from "stripe";
import { stripe } from "@/lib/stripe";
import { isOver, renews } from "./billing-period";
import {
  isAddonSubscription,
  isForAccount,
  ownerAllows,
  planItem,
  unreadProducts,
} from "./live-base-subscription";

const PAGE = 100;
const MAX_PAGES = 20;

/**
 * A product that is missing is not a missing subscription, which callers take
 * as "it has ended". So the error carries no code.
 */
const readProduct = async (id: string, client: Pick<Stripe, "products">) => {
  try {
    return [id, await client.products.retrieve(id)] as const;
  } catch (cause) {
    throw new Error(`Stripe product ${id} could not be read`, { cause });
  }
};

/** With the products in it read, where only they can say whether it is a plan. */
export async function withProducts(
  subscription: Stripe.Subscription,
  client: Pick<Stripe, "products"> = stripe,
): Promise<Stripe.Subscription> {
  const unread = unreadProducts(subscription);
  if (unread.length === 0) return subscription;
  const products = new Map(await Promise.all(unread.map((id) => readProduct(id, client))));
  const data = subscription.items.data.map((item) => {
    const product = typeof item.price?.product === "string" && products.get(item.price.product);
    return product ? { ...item, price: { ...item.price, product } } : item;
  });
  return { ...subscription, items: { ...subscription.items, data } };
}

/** A subscription as Stripe has it now. */
export const readSubscription = async (id: string) =>
  withProducts(await stripe.subscriptions.retrieve(id));

/** Every subscription a Stripe customer has had, not only the first page. */
export async function everySubscriptionOf(
  customer: string,
  client: Pick<Stripe, "subscriptions"> = stripe,
): Promise<Stripe.Subscription[]> {
  const all: Stripe.Subscription[] = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const { data, has_more } = await client.subscriptions.list({
      customer,
      status: "all",
      limit: PAGE,
      ...(all.length ? { starting_after: all[all.length - 1].id } : {}),
    });
    all.push(...data);
    if (!has_more || data.length === 0) return all;
  }
  throw new Error(`Stripe customer ${customer} has too many subscriptions to read`);
}

/**
 * The plan an account has with Stripe: never an add-on, never somebody else's.
 * The newest that `usable` accepts. Of two made in the same second, the one the
 * account already holds.
 */
export function pickPlan(
  all: Stripe.Subscription[],
  account: { id: string; subscriptionId: string | null },
  customerId: string,
  usable: (sub: Stripe.Subscription) => boolean,
): { plan: Stripe.Subscription | null; found: number; somebodyElses: boolean } {
  const held = (sub: Stripe.Subscription) => Number(sub.id === account.subscriptionId);
  const plans = all.filter((sub) => !isAddonSubscription(sub) && planItem(sub) && usable(sub));
  const own = plans
    .filter((sub) => isForAccount(sub, { id: account.id, stripeCustomerId: customerId }))
    .sort((a, b) => b.created - a.created || held(b) - held(a));
  return {
    plan: own[0] ?? null,
    found: all.length,
    somebodyElses: own.length === 0 && plans.length > 0,
  };
}

export async function planSubscriptionOf(
  account: { id: string; subscriptionId: string | null },
  customerId: string,
  usable: (sub: Stripe.Subscription) => boolean,
) {
  const all = await everySubscriptionOf(customerId);
  const read = await Promise.all(all.map((sub) => (usable(sub) ? withProducts(sub) : sub)));
  return pickPlan(read, account, customerId, usable);
}

// A plan Stripe still bills, or is still trying to.
const BILLED = ["active", "trialing", "past_due"];
export const isBilled = (sub: Stripe.Subscription) => BILLED.includes(sub.status);

/**
 * The plan to cancel or to take up again: one that is being billed before one
 * that isn't, and the one on the account before another. What is recorded there
 * can be an add-on, over, or gone from Stripe. Who the plan belongs to is the
 * caller's to check (mayChangePlan).
 */
export async function planToChange(
  account: { id: string; subscriptionId: string | null },
  customerId: string,
): Promise<{ plan: Stripe.Subscription | null; somebodyElses: boolean }> {
  let stored: Stripe.Subscription | null = null;
  if (account.subscriptionId) {
    stored = await readSubscription(account.subscriptionId).catch((err: unknown) => {
      if ((err as { code?: string } | null)?.code === "resource_missing") return null;
      throw err;
    });
    if (stored && (isAddonSubscription(stored) || isOver(stored))) stored = null;
    if (stored && isBilled(stored)) return { plan: stored, somebodyElses: false };
  }
  const billed = await planSubscriptionOf(account, customerId, isBilled);
  if (billed.plan) return billed;
  if (stored) return { plan: stored, somebodyElses: false };
  return planSubscriptionOf(account, customerId, (sub) => !isOver(sub));
}

/** A plan that Stripe will charge for again, or is still trying to. */
export const isStillBilled = (sub: Stripe.Subscription) => isBilled(sub) && renews(sub);

/**
 * May this account cancel the plan, or take it up again? It must be billed to
 * the account's own Stripe customer and not name somebody else.
 */
export const mayChangePlan = (plan: Stripe.Subscription, userId: string, customerId: string) =>
  (typeof plan.customer === "string" ? plan.customer : plan.customer?.id) === customerId &&
  ownerAllows(plan, userId);
