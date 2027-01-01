/**
 * When an account's subscription began and ended: one entry for each change,
 * kept in the same commit as the change, and read back in one way.
 *
 * Every writer of `subscriptionStatus` from Stripe calls `recordChange` once
 * its own write has matched the account, with the status the account had. So
 * two deliveries of one change leave one change on record, whichever was first.
 */
import type { Prisma, SubscriptionStatus } from "@prisma/client";
import type Stripe from "stripe";
import { recordSubscriptionEvent, type SubscriptionEventType } from "@/lib/billing/subscription-event";

type Status = SubscriptionStatus | null;
type HistoryDb = Pick<Prisma.TransactionClient, "subscriptionEvent">;

const SUBSCRIBED: readonly string[] = ["ACTIVE", "PAST_DUE"];
const isSubscribed = (status: unknown) => typeof status === "string" && SUBSCRIBED.includes(status);

const STARTED = ["SUBSCRIPTION_ACTIVATED", "SUBSCRIPTION_REACTIVATED"] as const;
const ENDED = "CANCELED";
/** Entries that can hold a change of status. */
const KINDS = [...STARTED, ENDED, "TIER_CHANGED", "PAYMENT_FAILED"];

/** What Stripe calls a subscription it has stopped: unpaid for too long, run out or paused. */
const STOPPED: readonly string[] = ["unpaid", "incomplete", "incomplete_expired", "paused", "canceled"];
const RUNNING: readonly string[] = ["active", "trialing", "past_due"];

/** The entries of an account that say when it was subscribed. */
export const HISTORY_ENTRIES = {
  where: { eventType: { in: KINDS } },
  orderBy: { createdAt: "asc" },
  select: { eventType: true, createdAt: true, payload: true },
} satisfies Prisma.User$subscriptionEventsArgs;

export type HistoryEntry = { eventType: string; createdAt: Date; payload?: unknown };

/** One change of status. `owed` and `paid` are within a subscription. `chargedFrom` is when the money starts, for a beginning. */
export interface Change {
  which: "began" | "ended" | "owed" | "paid";
  at: Date;
  chargedFrom: Date;
  /** Whether the entry itself says when the money starts. */
  saysCharge: boolean;
}

const dateOr = (value: unknown, otherwise: Date) => {
  const read = typeof value === "string" ? new Date(value) : null;
  return read && !Number.isNaN(read.getTime()) ? read : otherwise;
};

/**
 * What an entry says changed. Entries kept before both statuses were did not
 * say what the account became, so that is read from what Stripe said of it. An
 * entry where nothing changed, such as what a checkout bought, is null.
 */
function changeOf({ eventType, createdAt, payload }: HistoryEntry): Change | null {
  const said = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  const at = dateOr(said.at, createdAt);
  const change = (which: Change["which"]): Change => ({
    which,
    at,
    chargedFrom: dateOr(said.chargedFrom, at),
    saysCharge: typeof said.chargedFrom === "string",
  });
  if ("status" in said) {
    const was = isSubscribed(said.previousStatus);
    const is = isSubscribed(said.status);
    if (was !== is) return change(is ? "began" : "ended");
    if (!is || said.previousStatus === said.status) return null;
    return change(said.status === "ACTIVE" ? "paid" : "owed");
  }
  if (eventType === ENDED) return change("ended");
  if ((STARTED as readonly string[]).includes(eventType)) return change("began");
  const { previousStatus, stripeStatus } = said;
  if (typeof previousStatus !== "string" || typeof stripeStatus !== "string") return null;
  const was = isSubscribed(previousStatus);
  if (was && STOPPED.includes(stripeStatus)) return change("ended");
  if (!was && RUNNING.includes(stripeStatus)) return change("began");
  if (!was) return null;
  return change(stripeStatus === "past_due" ? "owed" : "paid");
}

/** An account's changes, in the order they happened. */
export const changesIn = (entries: readonly HistoryEntry[]): Change[] =>
  entries
    .flatMap((entry) => changeOf(entry) ?? [])
    .sort((a, b) => a.at.getTime() - b.at.getTime());

/** Accounts with a subscription's start or end on record. The same reading as `changeOf`, for the database. */
export const SUBSCRIBED_ON_RECORD: Prisma.UserWhereInput = {
  OR: [
    { subscriptionEvents: { some: { eventType: { in: [...STARTED] } } } },
    ...SUBSCRIBED.flatMap((status) =>
      ["previousStatus", "status"].map((key) => ({
        subscriptionEvents: { some: { eventType: { in: KINDS }, payload: { path: [key], equals: status } } },
      })),
    ),
    // Before both statuses were kept.
    ...["active", "trialing"].map((stripeStatus) => ({
      subscriptionEvents: {
        some: {
          eventType: "TIER_CHANGED",
          AND: [
            { payload: { path: ["stripeStatus"], equals: stripeStatus } },
            { payload: { path: ["previousStatus"], string_contains: "" } },
          ],
        },
      },
    })),
  ],
};

/** Accounts whose entries say what each change was from and to. */
export const CHANGES_ON_RECORD: Prisma.UserWhereInput = {
  subscriptionEvents: { some: { eventType: { in: KINDS }, payload: { path: ["status"], string_contains: "" } } },
};

const seconds = (value: number | null | undefined) =>
  typeof value === "number" && value > 0 ? new Date(value * 1000) : null;

/**
 * When Stripe says it happened. A subscription that is over says when it
 * ended, and a new one when it started; anything else is as of the event, or
 * now when a page found it.
 */
function happenedAt(change: StatusChange, now: Date): Date {
  const { from, to, subscription, eventAt, sameSubscription } = change;
  const heard = eventAt ?? now;
  const said =
    isSubscribed(from) && !isSubscribed(to)
      ? seconds(subscription?.ended_at)
      : !isSubscribed(from) && isSubscribed(to) && !(sameSubscription && from !== "TRIAL")
        ? seconds(subscription?.start_date)
        : null;
  return said && said < heard ? said : heard;
}

export interface StatusChange {
  userId: string;
  /** The status the account had, and the one it was given. The same when nothing changed. */
  from: Status;
  to: Status;
  /** Stripe's copy, or only its id when Stripe no longer has it. None for a purchase without one. */
  subscription: (Pick<Stripe.Subscription, "id"> & Partial<Pick<Stripe.Subscription, "status" | "start_date" | "ended_at" | "trial_end">>) | null;
  /** Whether the account held this subscription already. */
  sameSubscription?: boolean;
  /** The subscription this one took the account from, when it was a different one. */
  replaced?: Pick<Stripe.Subscription, "id" | "status" | "ended_at"> | null;
  /** The Stripe event that said so, and when Stripe made it. */
  stripeEventId?: string | null;
  eventAt?: Date | null;
  /** What else the entry keeps, such as what a checkout bought. */
  details?: Record<string, string | null>;
}

/**
 * Coming back after a subscription ended is told apart from a first one. A
 * trial that ran out, or a checkout nobody paid, was never a subscription.
 */
async function hadOne(db: HistoryDb, { userId, from }: StatusChange): Promise<boolean> {
  const entries = await db.subscriptionEvent.findMany({
    ...HISTORY_ENTRIES,
    where: { ...HISTORY_ENTRIES.where, userId },
    take: 200,
  });
  if (changesIn(entries).length > 0) return true;
  // Older accounts were cancelled with nothing kept of it.
  return from === "CANCELED" && !entries.some((entry) => "status" in ((entry.payload ?? {}) as object));
}

async function kindOf(db: HistoryDb, change: StatusChange): Promise<SubscriptionEventType> {
  const { from, to } = change;
  if (from === to) return "TIER_CHANGED";
  if (to === "PAST_DUE") return "PAYMENT_FAILED";
  if (to === "CANCELED") return "CANCELED";
  if (isSubscribed(from) || to !== "ACTIVE") return "TIER_CHANGED";
  return (await hadOne(db, change)) ? "SUBSCRIPTION_REACTIVATED" : "SUBSCRIPTION_ACTIVATED";
}

/**
 * The end of the subscription held before, when it was over before this one
 * started and nothing had said so yet. Its own event will find another
 * subscription on the account and change nothing.
 */
function endBeforeThis({ userId, from, to, subscription, replaced }: StatusChange): StatusChange | null {
  const ended = seconds(replaced?.ended_at);
  const started = seconds(subscription?.start_date);
  if (!replaced || !ended || !started || ended > started || !isSubscribed(from) || !isSubscribed(to)) return null;
  return { userId, from, to: "CANCELED", subscription: replaced, eventAt: ended };
}

/**
 * Keeps one change. Call it in the commit that makes the change, once that
 * write has matched the account as it was. An event that is on record already
 * and has now changed something gets an entry without its id, so the change is
 * never lost.
 */
export async function recordChange(db: HistoryDb, change: StatusChange): Promise<void> {
  const gap = endBeforeThis(change);
  if (gap) {
    await recordChange(db, gap);
    return recordChange(db, { ...change, from: gap.to, replaced: null });
  }
  const { userId, from, to, subscription, stripeEventId = null, details } = change;
  const now = new Date();
  const at = happenedAt(change, now);
  const firstCharge = seconds(subscription?.trial_end);
  const entry = {
    userId,
    eventType: await kindOf(db, change),
    payload: {
      ...details,
      subscriptionId: subscription?.id ?? null,
      stripeStatus: subscription?.status ?? null,
      previousStatus: from,
      status: to,
      at: at.toISOString(),
      ...(isSubscribed(to) ? { chargedFrom: (firstCharge && firstCharge > at ? firstCharge : at).toISOString() } : {}),
    },
  };
  const { kind } = await recordSubscriptionEvent({ ...entry, stripeEventId }, db);
  if (kind === "deduped" && from !== to) {
    await recordSubscriptionEvent({ ...entry, stripeEventId: null }, db);
  }
}

/**
 * When an account first paid for each subscription it began: the day its free
 * days ended, unless that payment failed, and then the day it was caught up.
 * One that hasn't been paid yet, or was left first, is not among them.
 */
export function firstPaidAt(changes: readonly Change[]): Date[] {
  return changes.flatMap((began, i) => {
    if (began.which !== "began") return [];
    const after = changes.slice(i + 1);
    const over = after.find((change) => change.which === "ended")?.at ?? null;
    const owed = after.find((change) => change.which !== "paid");
    // Stripe takes an hour or so to try the first payment once free days end.
    const failed = owed?.which === "owed" && owed.at.getTime() - began.chargedFrom.getTime() < 3 * 86_400_000;
    const paid = failed ? (after.find((change) => change.which === "paid" && change.at >= owed.at)?.at ?? null) : began.chargedFrom;
    return paid && (!over || over > paid) ? [paid] : [];
  });
}
