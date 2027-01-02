import type { Prisma } from "@prisma/client";
import type Stripe from "stripe";
import { planItem } from "./live-base-subscription";

// Stripe counts in whole seconds. Anything outside these years is not a billing
// date: a fraction, a count in milliseconds, or nonsense.
const EARLIEST = Date.UTC(2000, 0, 1) / 1000;
const LATEST = Date.UTC(2100, 0, 1) / 1000;

const at = (seconds: unknown) =>
  typeof seconds === "number" && Number.isInteger(seconds) && seconds >= EARLIEST && seconds < LATEST
    ? new Date(seconds * 1000)
    : undefined;

/** A subscription that is over. Stripe can't take it up again. */
export const isOver = (subscription: Pick<Stripe.Subscription, "status">) =>
  subscription.status === "canceled" || subscription.status === "incomplete_expired";

/** The dates Stripe bills the plan for now; a period that ends before it starts is none. */
export function periodOf(subscription: Stripe.Subscription | null | undefined): { start?: Date; end?: Date } {
  const item = planItem(subscription);
  const start = at(item?.current_period_start);
  const end = at(item?.current_period_end);
  // A start alone would stand beside the end of another period.
  if (!end) return {};
  return start && start >= end ? {} : { start, end };
}

/** When Stripe ended a subscription, where it says so. */
export const endedOn = (subscription: { ended_at?: number | null }) => at(subscription.ended_at);

/**
 * When a subscription that was told to stop does so. Null when it goes on.
 * Undefined when it stops at the end of a period Stripe gives no date for.
 */
export function stopsOn(subscription: Stripe.Subscription): Date | null | undefined {
  const given = at(subscription.cancel_at);
  return subscription.cancel_at_period_end ? (given ?? periodOf(subscription).end) : (given ?? null);
}

/** Whether it is billed again when this period ends. */
export function renews(subscription: Stripe.Subscription): boolean {
  const stops = stopsOn(subscription);
  const { end } = periodOf(subscription);
  return stops === null || Boolean(!subscription.cancel_at_period_end && stops && end && stops > end);
}

/**
 * The billing dates to write for a subscription. What Stripe leaves out keeps
 * the stored date while the account goes on with the same subscription. On
 * another one the old date is cleared: it was the end of something else. One
 * that is over ended the day it did, not when its period would have. One that
 * was told to stop is not billed again, and ends on the day it was told to.
 */
export function billingPeriod(subscription: Stripe.Subscription, heldSubscriptionId: string | null) {
  const { start, end } = periodOf(subscription);
  const missing = heldSubscriptionId === subscription.id ? undefined : null;
  if (isOver(subscription)) {
    return {
      subscriptionEndsAt: endedOn(subscription) ?? missing,
      nextBillingDate: null,
      lastBillingDate: start ?? missing,
    };
  }
  if (!renews(subscription)) {
    return {
      subscriptionEndsAt: stopsOn(subscription) ?? end ?? missing,
      nextBillingDate: null,
      lastBillingDate: start ?? missing,
    };
  }
  return {
    subscriptionEndsAt: end ?? missing,
    nextBillingDate: end ?? missing,
    lastBillingDate: start ?? missing,
  };
}

/** What a page or a delivery knew of the account before it asked Stripe. */
export interface PlanBefore {
  subscriptionId: string | null;
  subscriptionStatus: Prisma.UserWhereInput["subscriptionStatus"];
  subscriptionEndsAt: Date | null;
  updatedAt: Date;
}

/** The fields planAsItWas needs. Read them BEFORE asking Stripe. */
export const PLAN_BEFORE = {
  subscriptionId: true,
  subscriptionStatus: true,
  subscriptionEndsAt: true,
  updatedAt: true,
} as const;

/**
 * True of the account only while nothing has written to it since it was read.
 * The plan looking the same is not enough: it can have failed and recovered, or
 * been bought outright, in between.
 */
export const planAsItWas = (before: PlanBefore): Prisma.UserWhereInput => ({
  subscriptionId: before.subscriptionId,
  subscriptionStatus: before.subscriptionStatus,
  subscriptionEndsAt: before.subscriptionEndsAt,
  updatedAt: before.updatedAt,
});

export class AccountChanged extends Error {
  constructor(userId: string) {
    super(`account ${userId} changed while Stripe was being read`);
  }
}

const TRIES = 4;

/**
 * Reads the account, asks Stripe, writes: `work` does all three, in that order,
 * and throws AccountChanged when its write found the account changed. What
 * Stripe said may then be the older word, so all of it is done again. An
 * account that never holds still is the caller's to deal with.
 */
export async function untilAccountHolds<T>(work: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries += 1) {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof AccountChanged) || tries === TRIES) throw error;
    }
  }
}
