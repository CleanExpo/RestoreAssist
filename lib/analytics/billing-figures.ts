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

/** Those of them who subscribed, whether or not they have stayed. */
export function convertedTrial(now: Date): Prisma.UserWhereInput {
  return {
    AND: [
      endedTrial(now),
      {
        OR: [
          { subscriptionId: { not: null } },
          { subscriptionStatus: { in: ["ACTIVE", "PAST_DUE"] } },
        ],
      },
    ],
  };
}
