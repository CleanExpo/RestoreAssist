import type Stripe from "stripe";
import { stripe } from "@/lib/stripe";
import { isAddonSubscription, isForAccount, planItem } from "./live-base-subscription";

const PAGE = 100;
const MAX_PAGES = 20;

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

export const planSubscriptionOf = async (
  account: { id: string; subscriptionId: string | null },
  customerId: string,
  usable: (sub: Stripe.Subscription) => boolean,
) => pickPlan(await everySubscriptionOf(customerId), account, customerId, usable);

/**
 * The plan to cancel or to take up again. The one on the account, unless what
 * is recorded there is an add-on or is gone from Stripe: then the plan is
 * looked for. Who it belongs to is the caller's to check.
 */
export async function planToChange(
  account: { id: string; subscriptionId: string | null },
  customerId: string,
  usable: (sub: Stripe.Subscription) => boolean,
): Promise<{ plan: Stripe.Subscription | null; somebodyElses: boolean }> {
  if (account.subscriptionId) {
    const stored = await stripe.subscriptions
      .retrieve(account.subscriptionId)
      .catch((err: unknown) => {
        if ((err as { code?: string } | null)?.code === "resource_missing") return null;
        throw err;
      });
    if (stored && !isAddonSubscription(stored)) return { plan: stored, somebodyElses: false };
  }
  return planSubscriptionOf(account, customerId, usable);
}
