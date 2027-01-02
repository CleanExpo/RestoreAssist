/**
 * The one owner of "your plan has started, here is your receipt". Owed from the
 * commit that began the plan and sent once per checkout, whether by the
 * delivery that began it or, when that never got to it, by the retry job.
 */
import type { Prisma } from "@prisma/client";
import type Stripe from "stripe";
import { getAppUrl } from "@/lib/app-url";
import { periodOf, renews } from "@/lib/billing/billing-period";
import { readSubscription } from "@/lib/billing/customer-subscriptions";
import { isLiveBaseSubscription, planNameFromStripe } from "@/lib/billing/live-base-subscription";
import { ALREADY_SENT, resendOwedEmails } from "@/lib/billing/owed-email";
import { amountFromStripe } from "@/lib/billing/stripe-amount";
import { sendSubscriptionActivatedEmail } from "@/lib/email";
import { deliverEmailOnce, queueEmailDelivery } from "@/lib/email-delivery-ledger";
import { reportError } from "@/lib/observability";
import { prisma } from "@/lib/prisma";
import { stripe } from "@/lib/stripe";

const KIND = "SUBSCRIPTION_RECEIPT";
const KEY = "subscription-receipt:";

const message = (sessionId: string, userId: string) => ({
  idempotencyKey: `${KEY}${sessionId}`,
  kind: KIND,
  payloadIdentity: `${userId}|${sessionId}`,
});

/** Call it in the transaction that begins the plan. */
export async function queueReceipt(
  session: Pick<Stripe.Checkout.Session, "id">,
  userId: string,
  db: Pick<Prisma.TransactionClient, "user" | "outboundEmailDelivery">,
): Promise<void> {
  const user = await db.user.findUnique({ where: { id: userId }, select: { email: true } });
  if (!user?.email) return;
  await queueEmailDelivery({ ...message(session.id, userId), recipient: user.email }, db);
}

async function deliver(
  session: Stripe.Checkout.Session,
  subscription: Stripe.Subscription,
  userId: string,
): Promise<string | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { name: true, email: true },
  });
  if (!user?.email) return "no address";
  const currency = session.currency?.toUpperCase() ?? null;
  const amount =
    currency && typeof session.amount_total === "number"
      ? amountFromStripe(session.amount_total, currency)
      : null;
  const { replayed } = await deliverEmailOnce({
    ...message(session.id, userId),
    recipient: user.email,
    recipientMayChange: true,
    send: () =>
      sendSubscriptionActivatedEmail({
        recipientEmail: user.email,
        recipientName: user.name ?? "there",
        planName: planNameFromStripe(subscription) ?? session.metadata?.tier ?? "RestoreAssist",
        // Unknown is left out of the email. It is not nothing.
        charged: currency && amount !== null ? { amount, currency } : null,
        invoiceUrl:
          typeof session.invoice === "string" ? null : (session.invoice?.hosted_invoice_url ?? null),
        dashboardUrl: `${getAppUrl()}/dashboard`,
        nextBillingDate: (renews(subscription) && periodOf(subscription).end) || null,
      }),
  });
  return replayed ? ALREADY_SENT : null;
}

/** Never throws: the plan has begun, and a failed email must not undo that. */
export async function sendReceipt(
  session: Stripe.Checkout.Session,
  subscription: Stripe.Subscription,
  userId: string,
): Promise<void> {
  try {
    await deliver(session, subscription, userId);
  } catch (error) {
    reportError(error, { stage: "subscription-receipt", sessionId: session.id, userId });
  }
}

/** Sends the receipts that are proven not to have gone out. */
export function resendUnsentReceipts(): Promise<number> {
  const sessionOf = (row: { idempotencyKey: string }) => row.idempotencyKey.slice(KEY.length);
  return resendOwedEmails(
    {
      kind: KIND,
      what: "Subscription receipt",
      contextOf: (row) => ({ stage: "subscription-receipt:resend", sessionId: sessionOf(row) }),
    },
    async (row) => {
      const session = await stripe.checkout.sessions.retrieve(sessionOf(row), { expand: ["invoice"] });
      const userId = session.metadata?.userId;
      const subscriptionId =
        typeof session.subscription === "string" ? session.subscription : session.subscription?.id;
      if (!userId || !subscriptionId) return "the checkout names no account or no subscription";
      const subscription = await readSubscription(subscriptionId);
      // It says the plan is running now.
      if (!isLiveBaseSubscription(subscription)) return "the subscription is no longer running";
      return deliver(session, subscription, userId);
    },
  );
}
