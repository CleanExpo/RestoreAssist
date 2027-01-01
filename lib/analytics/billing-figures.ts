/** The staff billing panel's figures, each worked out over one stated group. */
import type { Prisma } from "@prisma/client";
import { PRICING_CONFIG } from "@/lib/pricing";
import {
  changesIn,
  CHANGES_ON_RECORD,
  HISTORY_ENTRIES,
  SUBSCRIBED_ON_RECORD,
  type HistoryEntry,
} from "@/lib/billing/subscription-history";

// The yearly plan is no longer sold, so the catalogue has no price for it.
// Those still on it pay $1,188 a year.
const YEARLY_AMOUNT_AUD = 1188;

/**
 * How often a plan is billed, going by the start of the name it was given:
 * "Monthly Plan - 50 Reports" is monthly, and "Yearly Plan - 70 Reports/Month"
 * is yearly. "Base" is what Stripe calls the monthly price, and was kept as the
 * plan's name for a time. Null for a plan that is neither, such as Lifetime.
 */
export function billingInterval(plan: string | null): "month" | "year" | null {
  const name = (plan ?? "").trim();
  if (/^(yearly|annual)/i.test(name)) return "year";
  return /^(monthly|base$)/i.test(name) ? "month" : null;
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
          SUBSCRIBED_ON_RECORD,
          // Cancelled before both statuses were kept: only the end of a
          // subscription marked an account so.
          {
            subscriptionStatus: "CANCELED",
            NOT: CHANGES_ON_RECORD,
            OR: [{ subscriptionId: { not: null } }, { subscriptionEvents: { some: { eventType: "CANCELED" } } }],
          },
        ],
      },
    ],
  };
}

/** What an account's history says about when it was subscribed. */
export const SUBSCRIPTION_HISTORY = {
  subscriptionStatus: true,
  subscriptionEndsAt: true,
  createdAt: true,
  subscriptionEvents: HISTORY_ENTRIES,
} satisfies Prisma.UserSelect;
export type SubscriptionHistory = Prisma.UserGetPayload<{ select: typeof SUBSCRIPTION_HISTORY }>;

/** Lifetime access is bought once. It is no subscription to renew or to leave. */
const SUBSCRIBER: Prisma.UserWhereInput = { lifetimeAccess: false };

/** Accounts something happened to since a moment: only these need their history read. */
export const movedSince = (since: Date): Prisma.UserWhereInput => ({
  ...SUBSCRIBER,
  OR: [
    { subscriptionEvents: { some: { ...HISTORY_ENTRIES.where, createdAt: { gte: since } } } },
    { subscriptionStatus: { in: ["CANCELED", "EXPIRED"] }, subscriptionEndsAt: { gte: since } },
  ],
});

/** Accounts subscribed at a moment that nothing has happened to since. */
export const steadySince = (since: Date): Prisma.UserWhereInput => ({
  ...SUBSCRIBER,
  subscriptionStatus: { in: ["ACTIVE", "PAST_DUE"] },
  createdAt: { lt: since },
  subscriptionEvents: { none: { ...HISTORY_ENTRIES.where, createdAt: { gte: since } } },
});

/** Those of them with no start on record. */
export const undatedSince = (since: Date): Prisma.UserWhereInput => ({
  AND: [steadySince(since), { NOT: SUBSCRIBED_ON_RECORD }],
});

/** Active subscribers who may still be in the free days they subscribed during. */
export const perhapsFree = (now: Date): Prisma.UserWhereInput => ({
  ...SUBSCRIBER,
  subscriptionStatus: "ACTIVE",
  trialEndsAt: { gt: new Date(now.getTime() - FREE_DAYS_PAST_TRIAL) },
});

/** Stripe won't start charging within two days of a checkout, so free days can end that much after the trial. */
const FREE_DAYS_PAST_TRIAL = 3 * 86_400_000;

/**
 * Whether an active subscriber is still in the free days they subscribed
 * during. The entry that began it says when Stripe starts charging. Without
 * one, nothing is charged until the period Stripe gave them ends, which is
 * when the trial does; someone charged at once has a period that runs on well
 * past the trial they left.
 */
export function notYetCharged(
  account: { trialEndsAt: Date | null; subscriptionEndsAt: Date | null; subscriptionEvents?: readonly HistoryEntry[] },
  now: Date,
): boolean {
  const { trialEndsAt, subscriptionEndsAt } = account;
  const began = changesIn(account.subscriptionEvents ?? []).filter((change) => change.which === "began").at(-1);
  if (began?.saysCharge) return began.chargedFrom > now;
  if (!trialEndsAt || !subscriptionEndsAt) return false;
  return subscriptionEndsAt > now && subscriptionEndsAt.getTime() <= trialEndsAt.getTime() + FREE_DAYS_PAST_TRIAL;
}

/**
 * Who left between two moments. `rate` is over those subscribed at the start,
 * and counts only them, so it can't pass 100%. `count` is everyone who left,
 * those who joined and left in between included. Somebody who left and came
 * back still left, and an end recorded twice is one end. `undated` is how many
 * of those here at the start have no start before it on record.
 *
 * `moved` are the accounts something happened to since; `steady` is how many
 * were subscribed at the start and have been since with nothing to read.
 */
export function churn(
  moved: SubscriptionHistory[],
  steady: { count: number; undated: number },
  since: Date,
  now: Date,
) {
  let count = 0;
  let atStart = steady.count;
  let lost = 0;
  let undated = steady.undated;
  for (const account of moved) {
    const turns = changesIn(account.subscriptionEvents).filter(
      ({ which, at }) => (which === "began" || which === "ended") && at <= now,
    );
    const current = account.subscriptionStatus === "ACTIVE" || account.subscriptionStatus === "PAST_DUE";
    // An end stamped on the account with no entry for it, which older ones
    // don't have. A trial that ran out is marked expired too, so that counts
    // only for an account known to have subscribed.
    const stamp = account.subscriptionEndsAt;
    const last = turns.at(-1);
    if (
      !current && stamp && stamp <= now &&
      (last ? last.which === "began" && last.at <= stamp : account.subscriptionStatus === "CANCELED")
    ) {
      turns.push({ which: "ended", at: stamp, chargedFrom: stamp, saysCharge: false });
    }
    const left = turns.some(
      (turn, i) => turn.which === "ended" && turn.at >= since && turns[i - 1]?.which !== "ended",
    );
    // Subscribed at the start if the last thing before it was a beginning, or
    // the first thing after it an end. With nothing to read, it goes by the
    // account. One that wasn't there at the start wasn't subscribed then.
    const before = turns.filter((turn) => turn.at < since).at(-1);
    const after = turns.find((turn) => turn.at >= since);
    const subscribed =
      account.createdAt < since && (before ? before.which === "began" : after ? after.which === "ended" : current);
    if (left) count += 1;
    if (!subscribed) continue;
    atStart += 1;
    if (left) lost += 1;
    if (!before) undated += 1;
  }
  return { count, undated, rate: atStart > 0 ? Math.round((lost / atStart) * 1000) / 10 : 0 };
}

/**
 * How add-on sales moved, as a percentage and in words. A rise from nothing
 * has no percentage, so the words say "New".
 */
export function addonChange(now: number, before: number): { percent: number; text: string } {
  if (!(before > 0)) return now > 0 ? { percent: 100, text: "New" } : { percent: 0, text: "0%" };
  const percent = Math.round((((now || 0) - before) / before) * 1000) / 10;
  return { percent, text: `${percent > 0 ? "+" : ""}${percent}%` };
}
