/**
 * RA-8705 — the one owner of "tell the account holder about their base plan".
 *
 * Decides who is told, what they are told, and that they are told once. The
 * Stripe webhook calls the two tell functions after its status write. A failed
 * message never fails the webhook; only an invoice Stripe can't be asked about
 * does, because Stripe then sends the event again. A failed message is
 * reported, and the email ledger holds the durable outcome (FAILED or
 * AMBIGUOUS, never SENT without a provider receipt). A "plan ended" email that
 * is proven unsent is sent again by the scheduled retry job; a failed-renewal
 * email waits for Stripe's next attempt on the same invoice.
 *
 * Once only comes from OutboundEmailDelivery.idempotencyKey (unique) for the
 * email, and from a fixed notification id for the in-app notice. Both are
 * keyed on the Stripe invoice or subscription, not on the Stripe event, so a
 * redelivered event and a later retry of the same invoice are silent.
 */

import type { Prisma } from "@prisma/client";
import type Stripe from "stripe";
import { getAppUrl } from "@/lib/app-url";
import { ALREADY_SENT, resendOwedEmails } from "@/lib/billing/owed-email";
import { readSubscription } from "@/lib/billing/customer-subscriptions";
import { hasLifetime } from "@/lib/billing/lifetime";
import { amountInWords } from "@/lib/billing/stripe-amount";
import {
  isAddonSubscription,
  isProvenHolder,
  type HeldSubscription,
} from "@/lib/billing/live-base-subscription";
import {
  sendPaymentFailedEmail,
  sendSubscriptionCancelledEmail,
} from "@/lib/email";
import {
  deliverEmailOnce,
  ledgerRowIsFor,
  queueEmailDelivery,
} from "@/lib/email-delivery-ledger";
import {
  notifyPaymentFailed,
  notifySubscriptionCancelled,
} from "@/lib/notifications";
import { reportError } from "@/lib/observability";
import { prisma } from "@/lib/prisma";
import { stripe } from "@/lib/stripe";

const HOLDER_FIELDS = {
  id: true,
  name: true,
  email: true,
  subscriptionId: true,
  stripeCustomerId: true,
  subscriptionPlan: true,
  subscriptionEndsAt: true,
  subscriptionStatus: true,
  lifetimeAccess: true,
} as const;

const DEFAULT_PLAN_NAME = "RestoreAssist";

// The account's billing page, not /billing/upgrade. proxy.ts leaves it open to
// a locked account, and it holds "Update Payment Method". The upgrade page
// would sell a past-due customer a second subscription.
const billingPageUrl = () => `${getAppUrl()}/dashboard/subscription`;

/** The server runs in UTC; a customer's "ended on" date is the Australian day. */
function australianDate(date: Date): string {
  return date.toLocaleDateString("en-AU", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "Australia/Sydney",
  });
}

/** Who a failed renewal is told to. Nobody when it isn't a plan, or isn't proven theirs. */
async function holderOfFailedPlan(invoice: Stripe.Invoice, subscriptionId: string) {
  const context = { invoiceId: invoice.id, subscriptionId };
  try {
    // Stripe copies the subscription's metadata onto the invoice.
    const metadata = invoice.parent?.subscription_details?.metadata ?? null;
    if (isAddonSubscription({ metadata })) return null;

    // User.subscriptionId is @unique, so at most one account holds it.
    // findUnique compiles only while that is true.
    const holder = await prisma.user.findUnique({
      where: { subscriptionId },
      select: HOLDER_FIELDS,
    });
    // Nobody holds it: an add-on or an unknown subscription.
    if (!holder || hasLifetime(holder)) return null;
    // RA-8708: the one holder rule (lib/billing/live-base-subscription.ts).
    if (!isProvenHolder(holder, { id: subscriptionId, metadata })) {
      reportError(
        new Error(
          "Payment failed notice not sent: the account is not proven to hold this subscription",
        ),
        {
          stage: "subscription-notice:payment-failed",
          userId: holder.id,
          ...context,
        },
      );
      return null;
    }
    return holder;
  } catch (error) {
    reportError(error, {
      stage: "subscription-notice:payment-failed",
      ...context,
    });
    return null;
  }
}

/**
 * A failed renewal: one email and one notice per Stripe invoice. They go by the
 * invoice as it is now, because it can have been paid since the event. Throws
 * when Stripe can't be asked, so that the delivery fails and is sent again.
 */
export async function tellHolderPaymentFailed(
  failed: Stripe.Invoice,
  subscriptionId: string,
): Promise<void> {
  if (!(await holderOfFailedPlan(failed, subscriptionId))) return;
  const invoice = failed.id ? await stripe.invoices.retrieve(failed.id) : failed;
  if (invoice.status === "paid" || invoice.status === "void") return;
  // Who is told, and where, is read after Stripe answered, not before.
  const holder = await holderOfFailedPlan(failed, subscriptionId);
  if (!holder) return;
  const context = { invoiceId: invoice.id, subscriptionId };
  try {
    const currency = (invoice.currency ?? "aud").toUpperCase();
    const amount = amountInWords(invoice.amount_remaining, currency);
    if (amount === null) throw new Error("Stripe gave no readable amount for the failed payment");

    await deliver(
      { stage: "subscription-notice:payment-failed", userId: holder.id, ...context },
      () =>
        deliverEmailOnce({
          idempotencyKey: `payment-failed:${invoice.id}`,
          kind: "PAYMENT_FAILED",
          recipient: holder.email,
          payloadIdentity: `${holder.id}|${invoice.id}`,
          recipientMayChange: true,
          send: () =>
            sendPaymentFailedEmail({
              recipientEmail: holder.email,
              recipientName: holder.name ?? "there",
              subscriptionPlan: holder.subscriptionPlan ?? DEFAULT_PLAN_NAME,
              amount,
              currency,
              nextAttemptOn: invoice.next_payment_attempt
                ? australianDate(new Date(invoice.next_payment_attempt * 1000))
                : null,
              updatePaymentUrl: billingPageUrl(),
            }),
        }),
    );
    await notifyPaymentFailed(
      holder.id,
      `${currency} ${amount}`,
      `payment-failed-${invoice.id}`,
    );
  } catch (error) {
    reportError(error, {
      stage: "subscription-notice:payment-failed",
      ...context,
    });
  }
}

/**
 * RA-8711: the one report for "a subscription ended, and this account was not
 * told because it is not proven to hold it". Used here, and by the Stripe
 * webhook when the RA-8707 holder rule refuses the downgrade, so the two
 * paths cannot drift apart.
 */
export function reportEndedNoticeWithheld(
  subscription: EndedSubscription,
  userId: string,
): void {
  reportError(
    new Error(
      "Subscription ended notice not sent: the account is not proven to hold this subscription",
    ),
    {
      stage: "subscription-notice:ended",
      subscriptionId: subscription.id,
      userId,
    },
  );
}

/**
 * RA-8708: the subscription a "plan ended" message is about. Stripe's copy when
 * there is one; only its id when Stripe no longer knows it (resource_missing).
 * The id is enough for an account holding it. An account with no id on file is
 * then reached only through its own ledger row (see resendUnsentEndedNotices).
 */
export type EndedSubscription = HeldSubscription;

const ENDED_KIND = "SUBSCRIPTION_ENDED";
const ENDED_KEY = "subscription-ended:";

/** The ledger identity of the one "plan ended" email owed to this account. */
function endedMessage(userId: string, subscriptionId: string) {
  return {
    idempotencyKey: `${ENDED_KEY}${subscriptionId}`,
    kind: ENDED_KIND,
    payloadIdentity: `${userId}|${subscriptionId}`,
  };
}

/**
 * Records, inside the downgrade's own transaction, that the holder is owed a
 * "plan ended" email, so resendUnsentEndedNotices can send it whatever stops
 * the send that follows the commit. It sends and reports nothing:
 * tellHolderSubscriptionEnded runs after the commit and does both.
 */
export async function queueEndedNotice(
  subscription: EndedSubscription,
  userId: string,
  db: Pick<Prisma.TransactionClient, "user" | "outboundEmailDelivery">,
): Promise<void> {
  const holder = await db.user.findUnique({
    where: { id: userId },
    select: HOLDER_FIELDS,
  });
  if (!holder || hasLifetime(holder)) return;
  if (!isProvenHolder(holder, subscription)) return;
  await queueEmailDelivery(
    { ...endedMessage(holder.id, subscription.id), recipient: holder.email },
    db,
  );
}

/** Why a "plan ended" email is not owed to an account. */
type NotOwed =
  | "no such account"
  | "the account has lifetime access"
  | "the account is not proven to hold this subscription"
  | "the account's plan is not cancelled"
  | "no stored end date";

/**
 * The one rule for whether this account is owed the email now.
 *
 * `recordedHolderId` is set only by the retry job, when Stripe no longer knows
 * the subscription and the owed row was written for this account. Rows are
 * written only after the holder rule accepted the account (queueEndedNotice,
 * and sendEndedNotice after this check), so the row carries that proof; the
 * holder rule itself decides what it is worth.
 */
async function endedNoticeOwed(
  subscription: EndedSubscription,
  userId: string,
  recordedHolderId: string | null = null,
) {
  const holder = await prisma.user.findUnique({
    where: { id: userId },
    select: HOLDER_FIELDS,
  });
  const no = (reason: NotOwed) => ({ owed: false as const, reason });
  if (!holder) return no("no such account");
  if (hasLifetime(holder)) return no("the account has lifetime access");
  if (!isProvenHolder(holder, subscription, recordedHolderId)) {
    return no("the account is not proven to hold this subscription");
  }
  if (holder.subscriptionStatus !== "CANCELED") {
    return no("the account's plan is not cancelled");
  }
  if (!holder.subscriptionEndsAt) return no("no stored end date");
  return {
    owed: true as const,
    holder,
    endedOn: australianDate(holder.subscriptionEndsAt),
  };
}

/** Sends the email and writes the in-app notice, each once. Says whether it found it sent. */
async function sendEndedNotice(
  subscriptionId: string,
  { holder, endedOn }: Extract<
    Awaited<ReturnType<typeof endedNoticeOwed>>,
    { owed: true }
  >,
  stage: string,
): Promise<{ replayed: boolean }> {
  const delivery = await deliver({ stage, subscriptionId, userId: holder.id }, () =>
    deliverEmailOnce({
      ...endedMessage(holder.id, subscriptionId),
      recipient: holder.email,
      recipientMayChange: true,
      send: () =>
        sendSubscriptionCancelledEmail({
          recipientEmail: holder.email,
          recipientName: holder.name ?? "there",
          subscriptionPlan: holder.subscriptionPlan ?? DEFAULT_PLAN_NAME,
          endedOn,
          resubscribeUrl: billingPageUrl(),
        }),
    }),
  );
  await notifySubscriptionCancelled(
    holder.id,
    endedOn,
    `subscription-ended-${subscriptionId}`,
  );
  return { replayed: delivery?.replayed ?? false };
}

/**
 * A base subscription ended: one email and one notice per subscription. Call
 * it after the downgrade write; the date told is the one read back from there.
 */
export async function tellHolderSubscriptionEnded(
  subscription: EndedSubscription,
  userId: string,
): Promise<void> {
  const context = { subscriptionId: subscription.id, userId };
  const stage = "subscription-notice:ended";
  try {
    const notice = await endedNoticeOwed(subscription, userId);
    if (notice.owed) {
      await sendEndedNotice(subscription.id, notice, stage);
    } else if (
      notice.reason === "the account is not proven to hold this subscription"
    ) {
      reportEndedNoticeWithheld(subscription, userId);
    } else if (
      notice.reason === "no stored end date" ||
      notice.reason === "the account's plan is not cancelled"
    ) {
      reportError(
        new Error(`Subscription ended notice not sent: ${notice.reason}`),
        { stage, ...context },
      );
    }
  } catch (error) {
    reportError(error, { stage, ...context });
  }
}

/**
 * Sends the "plan ended" emails that are proven not to have gone out. When each
 * one is tried, and when it is given up, is the owed-email job's.
 */
export function resendUnsentEndedNotices(): Promise<number> {
  const stage = "subscription-notice:ended-resend";
  const subscriptionOf = (row: { idempotencyKey: string }) => row.idempotencyKey.slice(ENDED_KEY.length);
  return resendOwedEmails({
    kind: ENDED_KIND,
    what: "Subscription ended email",
    contextOf: (row) => ({ stage, subscriptionId: subscriptionOf(row) }),
  }, async (row) => {
    const subscriptionId = subscriptionOf(row);
    // Stripe is asked again because the holder rule needs the owner the
    // subscription names, and the ledger does not store it.
    // A subscription Stripe no longer knows still has its id, which is all
    // the holder rule needs for the account that holds it.
    let goneFromStripe = false;
    const subscription: EndedSubscription = await readSubscription(subscriptionId)
      .catch((err: unknown) => {
        if ((err as { code?: string } | null)?.code === "resource_missing") {
          goneFromStripe = true;
          return { id: subscriptionId, metadata: null };
        }
        throw err;
      });
    const holding = await prisma.user.findUnique({
      where: { subscriptionId },
      select: { id: true },
    });
    // RA-8708: an account with no id on file is reached through the
    // Stripe customer the subscription belongs to; the holder rule still
    // has to accept it below.
    const customerId =
      typeof subscription.customer === "string"
        ? subscription.customer
        : (subscription.customer?.id ?? null);
    const byCustomer =
      !holding && !subscription.metadata?.userId && customerId
        ? await prisma.user.findFirst({
            where: { stripeCustomerId: customerId },
            select: { id: true },
          })
        : null;
    // RA-8708: once Stripe has deleted the subscription it names no owner and
    // no customer. An account with no id on file is then found by the row's
    // own address, and only if the row was written for that account.
    let userId =
      holding?.id ?? subscription.metadata?.userId ?? byCustomer?.id;
    let recordedHolderId: string | null = null;
    if (!userId && goneFromStripe) {
      recordedHolderId =
        (await accountTheRowWasFor(row, subscriptionId))?.id ?? null;
      userId = recordedHolderId ?? undefined;
    }
    const notice = userId
      ? await endedNoticeOwed(subscription, userId, recordedHolderId)
      : null;
    if (!notice?.owed) {
      return notice?.reason ?? "no account holds or is named by the subscription";
    }
    const { replayed } = await sendEndedNotice(subscriptionId, notice, stage);
    return replayed ? ALREADY_SENT : null;
  });
}

/**
 * The account an owed "plan ended" row was written for: the account at the
 * row's address whose id the row's hash binds (at most one can). None when the
 * address has changed since, or no account matches.
 */
async function accountTheRowWasFor(
  row: {
    idempotencyKey: string;
    kind: string;
    recipient: string;
    payloadHash: string;
  },
  subscriptionId: string,
): Promise<{ id: string } | null> {
  const candidates = await prisma.user.findMany({
    where: { email: { equals: row.recipient, mode: "insensitive" } },
    select: { id: true },
  });
  const owner = candidates.find((account) =>
    ledgerRowIsFor(
      row,
      endedMessage(account.id, subscriptionId).payloadIdentity,
    ),
  );
  return owner ? { id: owner.id } : null;
}

/** Waits for the send. A failure is reported and does not stop the notice. */
async function deliver<T>(
  context: { stage: string; [key: string]: unknown },
  send: () => Promise<T>,
): Promise<T | null> {
  try {
    return await send();
  } catch (error) {
    reportError(error, context);
    return null;
  }
}
