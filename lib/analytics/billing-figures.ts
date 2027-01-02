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
          // Or the end of one is on record as the change it was.
          ...SUBSCRIBED.map((was) => ({
            subscriptionEvents: { some: { eventType: CHANGED, payload: { path: ["previousStatus"], equals: was } } },
          })),
        ],
      },
    ],
  };
}

const STARTED = ["SUBSCRIPTION_ACTIVATED", "SUBSCRIPTION_REACTIVATED"] as const;
const ENDED = "CANCELED";
/** Any other change of status, with what it was and what Stripe then said of it. */
const CHANGED = "TIER_CHANGED";
const SUBSCRIBED: string[] = ["ACTIVE", "PAST_DUE"];
/** What Stripe calls a subscription it has stopped: unpaid for too long, run out or paused. */
const STOPPED: string[] = ["unpaid", "incomplete", "incomplete_expired", "paused", "canceled"];
const RUNNING: string[] = ["active", "trialing", "past_due"];

/** What an account's history says about when it was subscribed. */
export const SUBSCRIPTION_HISTORY = {
  subscriptionStatus: true,
  subscriptionEndsAt: true,
  createdAt: true,
  subscriptionEvents: {
    where: { eventType: { in: [...STARTED, ENDED, CHANGED] } },
    orderBy: { createdAt: "asc" },
    select: { eventType: true, createdAt: true, payload: true },
  },
} satisfies Prisma.UserSelect;
export type SubscriptionHistory = Prisma.UserGetPayload<{ select: typeof SUBSCRIPTION_HISTORY }>;

/** Everyone who is subscribed or ever was. */
export const everSubscribed: Prisma.UserWhereInput = {
  OR: [
    { subscriptionStatus: { in: ["ACTIVE", "PAST_DUE", "CANCELED"] } },
    { subscriptionEvents: { some: { eventType: { in: [...STARTED, ENDED, CHANGED] } } } },
  ],
};

/**
 * Whether an entry in the history is a subscription beginning or ending. One
 * that stops being paid, or is paused, has ended as surely as one that was
 * cancelled, and begins again if it is paid. Null for an entry that is neither,
 * such as what a checkout bought.
 */
function turn({ eventType, payload }: SubscriptionHistory["subscriptionEvents"][number]): "began" | "ended" | null {
  if (eventType === ENDED) return "ended";
  if (eventType !== CHANGED) return "began";
  const { previousStatus, stripeStatus } = (payload ?? {}) as Record<string, unknown>;
  if (typeof previousStatus !== "string" || typeof stripeStatus !== "string") return null;
  const was = SUBSCRIBED.includes(previousStatus);
  if (was && STOPPED.includes(stripeStatus)) return "ended";
  return !was && RUNNING.includes(stripeStatus) ? "began" : null;
}

/**
 * Whether an active subscriber is still in the free days they subscribed
 * during. Nothing is charged until those end, which is also when the period
 * Stripe gave them does. Someone charged at once has a period that runs past
 * the trial they left.
 */
export function notYetCharged(
  account: { trialEndsAt: Date | null; subscriptionEndsAt: Date | null },
  now: Date,
): boolean {
  const { trialEndsAt, subscriptionEndsAt } = account;
  return !!trialEndsAt && !!subscriptionEndsAt && trialEndsAt > now && subscriptionEndsAt <= trialEndsAt;
}

/**
 * Who left between two moments. `rate` is over those subscribed at the start,
 * and counts only them, so it can't pass 100%. `count` is everyone who left,
 * those who joined and left in between included. Somebody who left and came
 * back still left, and an end recorded twice is one end. `undated` is how many
 * subscribers were here at the start with no start on record: they are taken as
 * subscribed by then.
 */
export function churn(accounts: SubscriptionHistory[], since: Date, now: Date) {
  let count = 0;
  let atStart = 0;
  let lost = 0;
  let undated = 0;
  for (const account of accounts) {
    const events = account.subscriptionEvents.flatMap((event) => {
      const which = event.createdAt <= now ? turn(event) : null;
      return which ? [{ which, createdAt: event.createdAt }] : [];
    });
    const before = events.filter((event) => event.createdAt < since).at(-1);
    const after = events.find((event) => event.createdAt >= since);
    // An end that was stamped on the account but has no entry in its history,
    // which older ones don't. A trial that ran out is marked expired too, so
    // that counts only for an account known to have subscribed.
    const stamped =
      (account.subscriptionStatus === "CANCELED" ||
        (account.subscriptionStatus === "EXPIRED" && events.at(-1)?.which === "began")) &&
      account.subscriptionEndsAt !== null &&
      account.subscriptionEndsAt >= since &&
      account.subscriptionEndsAt <= now;
    const left =
      (stamped && before?.which !== "ended") ||
      events.some(
        (event, i) => event.createdAt >= since && event.which === "ended" && events[i - 1]?.which !== "ended",
      );
    const current = account.subscriptionStatus === "ACTIVE" || account.subscriptionStatus === "PAST_DUE";
    // Subscribed at the start if the last thing before it was a beginning, or
    // the first thing after it an end. With no history, it goes by the account.
    // An account that wasn't there at the start wasn't subscribed then. Nor was
    // one whose end was stamped before it, after the last beginning on record.
    const endedBefore =
      !current &&
      !after &&
      account.subscriptionEndsAt !== null &&
      account.subscriptionEndsAt < since &&
      (!before || before.createdAt <= account.subscriptionEndsAt);
    const here = account.createdAt < since;
    if (here && current && !events.some((event) => event.which === "began")) undated += 1;
    const subscribed =
      here &&
      !endedBefore &&
      (before ? before.which === "began" : after ? after.which === "ended" : stamped || current);
    if (left) count += 1;
    if (subscribed) atStart += 1;
    if (subscribed && left) lost += 1;
  }
  return { count, undated, rate: atStart > 0 ? Math.round((lost / atStart) * 1000) / 10 : 0 };
}

/** How add-on sales moved, in words. A rise from nothing has no percentage. */
export function addonChange(now: number, before: number): string {
  if (before <= 0) return now > 0 ? "New" : "0%";
  const percent = Math.round(((now - before) / before) * 1000) / 10;
  return `${percent > 0 ? "+" : ""}${percent}%`;
}
