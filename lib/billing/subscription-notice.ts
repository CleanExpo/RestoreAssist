/**
 * RA-8705 — the one owner of "tell the account holder about their base plan".
 *
 * Decides who is told, what they are told, and that they are told once. The
 * Stripe webhook calls these two functions after its status write. Neither
 * ever throws: a failed message must not fail the webhook. A failure is
 * reported, and the email ledger holds the durable outcome (FAILED or
 * AMBIGUOUS, never SENT without a provider receipt).
 *
 * Once only comes from OutboundEmailDelivery.idempotencyKey (unique) for the
 * email, and from a fixed notification id for the in-app notice. Both are
 * keyed on the Stripe invoice or subscription, not on the Stripe event, so a
 * redelivered event and a later retry of the same invoice are silent.
 */

import type Stripe from "stripe";
import { getAppUrl } from "@/lib/app-url";
import { getRecurringAddonBySubscriptionType } from "@/lib/billing/addon-registry";
import { ownerAllows } from "@/lib/billing/live-base-subscription";
import {
  sendPaymentFailedEmail,
  sendSubscriptionCancelledEmail,
} from "@/lib/email";
import { deliverEmailOnce } from "@/lib/email-delivery-ledger";
import {
  notifyPaymentFailed,
  notifySubscriptionCancelled,
} from "@/lib/notifications";
import { reportError } from "@/lib/observability";
import { prisma } from "@/lib/prisma";

const HOLDER_FIELDS = {
  id: true,
  name: true,
  email: true,
  subscriptionId: true,
  subscriptionPlan: true,
  subscriptionEndsAt: true,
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

/**
 * Stripe gives amounts in the currency's smallest unit. Most currencies have
 * two decimals, yen has none and dinar has three. Stripe also sends these two
 * with two decimals although the currency itself has none.
 * https://docs.stripe.com/currencies#special-cases
 */
const STRIPE_TWO_DECIMALS = ["ISK", "UGX"];

function amountInWords(smallestUnits: number, currency: string): string {
  const digits = STRIPE_TWO_DECIMALS.includes(currency)
    ? 2
    : (new Intl.NumberFormat("en-AU", {
        style: "currency",
        currency,
      }).resolvedOptions().maximumFractionDigits ?? 2);
  return (smallestUnits / 10 ** digits).toFixed(digits);
}

/**
 * The one rule for "may this account be told about this subscription?". It is
 * an allow-list: an account is told only on proof that the subscription is its
 * own. Proof is the stored subscription id; an account with none on file needs
 * the subscription to name it. Anything else is a no, including an account the
 * webhook reached by email address alone.
 */
function isProvenHolder(
  holder: { id: string; subscriptionId: string | null },
  subscriptionId: string,
  metadata: Stripe.Metadata | null | undefined,
): boolean {
  if (!ownerAllows({ metadata }, holder.id)) return false;
  return holder.subscriptionId
    ? holder.subscriptionId === subscriptionId
    : metadata?.userId === holder.id;
}

/** A failed renewal: one email and one notice per Stripe invoice. */
export async function tellHolderPaymentFailed(
  invoice: Stripe.Invoice,
  subscriptionId: string,
): Promise<void> {
  const context = { invoiceId: invoice.id, subscriptionId };
  try {
    // Stripe copies the subscription's metadata onto the invoice.
    const metadata = invoice.parent?.subscription_details?.metadata ?? null;
    if (
      metadata?.type &&
      getRecurringAddonBySubscriptionType(metadata.type)
    ) {
      return;
    }

    // User.subscriptionId is @unique, so at most one account holds it.
    // findUnique compiles only while that is true.
    const holder = await prisma.user.findUnique({
      where: { subscriptionId },
      select: HOLDER_FIELDS,
    });
    // Nobody holds it: an add-on or an unknown subscription.
    if (!holder || holder.lifetimeAccess) return;
    if (!isProvenHolder(holder, subscriptionId, metadata)) {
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
      return;
    }

    const currency = (invoice.currency ?? "aud").toUpperCase();
    const amount = amountInWords(invoice.amount_due, currency);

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
  subscription: Stripe.Subscription,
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
 * A base subscription ended: one email and one notice per subscription. Call
 * it after the downgrade write; the date told is the one read back from there.
 */
export async function tellHolderSubscriptionEnded(
  subscription: Stripe.Subscription,
  userId: string,
): Promise<void> {
  const context = { subscriptionId: subscription.id, userId };
  const stage = "subscription-notice:ended";
  try {
    const holder = await prisma.user.findUnique({
      where: { id: userId },
      select: HOLDER_FIELDS,
    });
    if (!holder || holder.lifetimeAccess) return;

    if (!isProvenHolder(holder, subscription.id, subscription.metadata)) {
      reportEndedNoticeWithheld(subscription, userId);
      return;
    }
    if (!holder.subscriptionEndsAt) {
      reportError(
        new Error("Subscription ended notice not sent: no stored end date"),
        { stage, ...context },
      );
      return;
    }
    const endedOn = australianDate(holder.subscriptionEndsAt);

    await deliver({ stage, ...context }, () =>
      deliverEmailOnce({
        idempotencyKey: `subscription-ended:${subscription.id}`,
        kind: "SUBSCRIPTION_ENDED",
        recipient: holder.email,
        payloadIdentity: `${holder.id}|${subscription.id}`,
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
      `subscription-ended-${subscription.id}`,
    );
  } catch (error) {
    reportError(error, { stage, ...context });
  }
}

/** Waits for the send. A failure is reported and does not stop the notice. */
async function deliver(
  context: { stage: string; [key: string]: unknown },
  send: () => Promise<unknown>,
): Promise<void> {
  try {
    await send();
  } catch (error) {
    reportError(error, context);
  }
}
