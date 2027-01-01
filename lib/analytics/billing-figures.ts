/** The staff billing panel's figures, each worked out over one stated group. */
import type { Prisma } from "@prisma/client";
import { PRICING_CONFIG } from "@/lib/pricing";

// The yearly plan is no longer sold, so the catalogue has no price for it.
// Those still on it pay $1,188 a year.
const YEARLY_AMOUNT_AUD = 1188;

/**
 * How often a plan is billed, going by the start of the name Stripe gave it:
 * "Monthly Plan - 50 Reports" is monthly, and "Yearly Plan - 70 Reports/Month"
 * is yearly. Null for a plan that is neither, such as Lifetime.
 */
export function billingInterval(plan: string | null): "month" | "year" | null {
  const name = (plan ?? "").trim();
  if (/^(yearly|annual)/i.test(name)) return "year";
  return /^monthly/i.test(name) ? "month" : null;
}

/** Active subscribers and what they bring in a month, by how they are billed. */
export function recurringRevenue(plans: Array<{ name: string | null; count: number }>) {
  const on = (interval: "month" | "year" | null) =>
    plans
      .filter((plan) => billingInterval(plan.name) === interval)
      .reduce((sum, plan) => sum + plan.count, 0);
  const monthly = on("month");
  const yearly = on("year");
  return {
    monthly: { count: monthly, revenue: monthly * PRICING_CONFIG.pricing.monthly.amount },
    yearly: { count: yearly, revenue: yearly * (YEARLY_AMOUNT_AUD / 12) },
    other: on(null),
  };
}

/**
 * Everyone whose trial is over: its last day has passed, or they left it for a
 * subscription. Someone who never had a trial is not among them.
 */
export function endedTrial(now: Date): Prisma.UserWhereInput {
  return {
    AND: [
      { trialEndsAt: { not: null } },
      {
        OR: [
          { trialEndsAt: { lte: now } },
          { subscriptionStatus: { in: ["ACTIVE", "PAST_DUE", "CANCELED", "EXPIRED"] } },
        ],
      },
    ],
  };
}

/**
 * Those of them who subscribed, whether or not they have stayed. A checkout
 * that was begun and never paid leaves a subscription's id behind, so an id
 * alone says nothing: the account has to have been turned on by one.
 */
export function convertedTrial(now: Date): Prisma.UserWhereInput {
  return {
    AND: [
      endedTrial(now),
      {
        OR: [
          { subscriptionStatus: { in: ["ACTIVE", "PAST_DUE"] } },
          // Only the end of a subscription the account held marks it cancelled.
          { subscriptionStatus: "CANCELED", subscriptionId: { not: null } },
          { subscriptionEvents: { some: { eventType: { in: [...STARTED] } } } },
        ],
      },
    ],
  };
}

const STARTED = ["SUBSCRIPTION_ACTIVATED", "SUBSCRIPTION_REACTIVATED"] as const;
const ENDED = "CANCELED";
/** What an account's history says about when it was subscribed. */
export const SUBSCRIPTION_HISTORY = {
  subscriptionStatus: true,
  subscriptionEndsAt: true,
  createdAt: true,
  subscriptionEvents: {
    where: { eventType: { in: [...STARTED, ENDED] } },
    orderBy: { createdAt: "asc" },
    select: { eventType: true, createdAt: true },
  },
} satisfies Prisma.UserSelect;
export type SubscriptionHistory = Prisma.UserGetPayload<{ select: typeof SUBSCRIPTION_HISTORY }>;

/** Everyone who is subscribed or ever was. */
export const everSubscribed: Prisma.UserWhereInput = {
  OR: [
    { subscriptionStatus: { in: ["ACTIVE", "PAST_DUE", "CANCELED"] } },
    { subscriptionEvents: { some: { eventType: { in: [...STARTED, ENDED] } } } },
  ],
};

/**
 * Who left between two moments. `rate` is over those subscribed at the start,
 * and counts only them, so it can't pass 100%. `count` is everyone who left,
 * those who joined and left in between included. Somebody who left and came
 * back still left, and an end recorded twice is one end. `undated` is how many
 * subscribers have no start on record: they are taken as subscribed all along.
 */
export function churn(accounts: SubscriptionHistory[], since: Date, now: Date) {
  let count = 0;
  let atStart = 0;
  let lost = 0;
  let undated = 0;
  for (const account of accounts) {
    const events = account.subscriptionEvents.filter((event) => event.createdAt <= now);
    const before = events.filter((event) => event.createdAt < since).at(-1);
    const after = events.find((event) => event.createdAt >= since);
    // An end that was stamped on the account but has no entry in its history,
    // which older ones don't.
    const stamped =
      account.subscriptionStatus === "CANCELED" &&
      account.subscriptionEndsAt !== null &&
      account.subscriptionEndsAt >= since &&
      account.subscriptionEndsAt <= now;
    const left =
      (stamped && before?.eventType !== ENDED) ||
      events.some(
        (event, i) =>
          event.createdAt >= since && event.eventType === ENDED && events[i - 1]?.eventType !== ENDED,
      );
    const current = account.subscriptionStatus === "ACTIVE" || account.subscriptionStatus === "PAST_DUE";
    if (current && !events.some((event) => event.eventType !== ENDED)) undated += 1;
    // Subscribed at the start if the last thing before it was a beginning, or
    // the first thing after it an end. With no history, it goes by the account.
    // An account that wasn't there at the start wasn't subscribed then.
    const subscribed =
      account.createdAt < since &&
      (before ? before.eventType !== ENDED : after ? after.eventType === ENDED : stamped || current);
    if (left) count += 1;
    if (subscribed) atStart += 1;
    if (subscribed && left) lost += 1;
  }
  return { count, undated, rate: atStart > 0 ? Math.round((lost / atStart) * 1000) / 10 : 0 };
}
