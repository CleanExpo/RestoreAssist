import type { Prisma } from "@prisma/client";
import type Stripe from "stripe";

/**
 * The period Stripe is billing now. It is on the subscription's item. What
 * Stripe leaves out is left out here too, so a write keeps the stored date
 * instead of making one up.
 */
export function billingPeriod(subscription: Stripe.Subscription): {
  subscriptionEndsAt?: Date;
  nextBillingDate?: Date;
  lastBillingDate?: Date;
} {
  const item = subscription.items?.data?.[0];
  const at = (seconds: number | null | undefined) =>
    typeof seconds === "number" && seconds > 0 ? new Date(seconds * 1000) : undefined;
  const end = at(item?.current_period_end);
  return {
    subscriptionEndsAt: end,
    nextBillingDate: end,
    lastBillingDate: at(item?.current_period_start),
  };
}

/** What a page or a delivery knew of the account before it asked Stripe. */
export interface PlanBefore {
  subscriptionId: string | null;
  subscriptionStatus: Prisma.UserWhereInput["subscriptionStatus"];
  subscriptionEndsAt: Date | null;
}

/**
 * True of the account only while its plan is as it was then. An answer that
 * took its time must not replace what was written from a newer one.
 */
export const planAsItWas = (before: PlanBefore): Prisma.UserWhereInput => ({
  subscriptionId: before.subscriptionId,
  subscriptionStatus: before.subscriptionStatus,
  subscriptionEndsAt: before.subscriptionEndsAt,
});
