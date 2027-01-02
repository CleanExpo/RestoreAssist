import type { Prisma } from "@prisma/client";
import type Stripe from "stripe";
import { billingPeriod } from "./billing-period";
import { everySubscriptionOf, pickPlan, withProducts } from "./customer-subscriptions";
import { isLiveBaseSubscription, planNameFromStripe } from "./live-base-subscription";
import { allowanceFor } from "./monthly-reset";
import { subscriptionStatusFromStripe, type StripeDerivedStatus } from "./stripe-status";

/** Given when a plan runs, taken when it has ended, left alone while it is late. */
const CREDITS = { ACTIVE: 999999, PAST_DUE: undefined, CANCELED: 0, EXPIRED: 0 } as const;

/**
 * What an account's plan fields should say, going by all its Stripe customer
 * has: the plan that runs, else one that is late, else the latest that ended.
 * Null when there is no plan to go by, and nothing should be changed.
 * For scripts/reconcile-stripe-subscriptions.ts, which brings its own client.
 */
export async function accountFromStripe(
  account: { id: string; subscriptionId: string | null; stripeCustomerId: string },
  client: Pick<Stripe, "subscriptions" | "products">,
): Promise<{
  data: Prisma.UserUncheckedUpdateManyInput;
  source: string;
  plan: Stripe.Subscription;
  status: StripeDerivedStatus;
} | null> {
  const listed = await everySubscriptionOf(account.stripeCustomerId, client);
  const all = await Promise.all(listed.map((sub) => withProducts(sub, client)));
  const pick = (usable: (sub: Stripe.Subscription) => boolean) =>
    pickPlan(all, account, account.stripeCustomerId, usable).plan;
  const plan =
    pick(isLiveBaseSubscription) ?? pick((sub) => sub.status === "past_due") ?? pick(() => true);
  if (!plan) return null;
  const status = subscriptionStatusFromStripe(plan);
  // A status nobody has decided on, or a trial that isn't the plan's.
  if (!status) return null;
  return {
    plan,
    status,
    source: `stripe-sub:${plan.id}:${plan.status}`,
    data: {
      subscriptionStatus: status,
      subscriptionId: plan.id,
      subscriptionPlan: planNameFromStripe(plan) ?? undefined,
      ...billingPeriod(plan, account.subscriptionId),
      ...allowanceFor(plan.id, account.subscriptionId),
      creditsRemaining: CREDITS[status],
    },
  };
}
