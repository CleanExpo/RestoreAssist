import { NextRequest, NextResponse } from "next/server";
import { stripe } from "@/lib/stripe";
import { prisma } from "@/lib/prisma";
import { headers } from "next/headers";
import Stripe from "stripe";
import { Prisma, SubscriptionStatus } from "@prisma/client";
import { sendSubscriptionActivatedEmail } from "@/lib/email";
import { warnIfZeroRows } from "@/lib/prisma-assert";
import { raiseUnrecordedPayment } from "@/lib/invoices/payment-alerts";
import { reconcileInvoicePaymentIntent } from "@/lib/invoices/reconcile-stripe-payment-intent";
import { isInvoiceOnlinePaymentEnabled } from "@/lib/invoices/online-payment";
import { billingInterval } from "@/lib/analytics/billing-figures";
import { recordChange, type StatusChange } from "@/lib/billing/subscription-history";
import {
  subscriptionStatusFromStripe,
  type StripeDerivedStatus,
} from "@/lib/billing/stripe-status";
import {
  fulfillLifetimeFromSession,
  fulfillAddonFromSession,
} from "@/lib/billing/fulfill-one-time";
import {
  applyRecurringAddonSubscription,
  fulfillRecurringAddonFromSession,
} from "@/lib/billing/fulfill-recurring-addon";
import { apiError } from "@/lib/api-errors";
import { rejectIfIOSCapacitor } from "@/lib/ios-billing-guard";
import { confirmStripeEvent } from "@/lib/billing/confirm-stripe-event";
import { PRICING_CONFIG } from "@/lib/pricing";
import {
  isProvenHolder,
  type HeldSubscription,
  ownerAllows,
} from "@/lib/billing/live-base-subscription";
import { linkAcceptedInvites } from "@/lib/account/accepted-invites";
import { reportError } from "@/lib/observability";
import { maySubscriptionTakeAccount } from "@/lib/billing/subscription-takes-account";
import {
  tellHolderPaymentFailed,
  queueEndedNotice,
  reportEndedNoticeWithheld,
  tellHolderSubscriptionEnded,
} from "@/lib/billing/subscription-notice";

/**
 * Best-effort human-readable plan name from a Stripe Subscription.
 * Prefers the Product name (e.g. "Monthly Plan - 50 Reports") embedded in
 * the first SubscriptionItem's price.product. Falls back to Price nickname,
 * then the recurring interval ("monthly" / "yearly"). Returns null if
 * Stripe hasn't expanded deep enough — caller should leave subscriptionPlan
 * untouched in that case.
 */
function derivePlanNameFromSubscription(
  subscription: Stripe.Subscription,
): string | null {
  const item = subscription.items?.data?.[0];
  if (!item) return null;
  const price = item.price;
  if (!price) return null;

  const product = price.product;
  const given =
    product && typeof product === "object" && "name" in product
      ? (product as Stripe.Product).name
      : price.nickname;
  // The plan's price is looked up by this name, so one that doesn't say how
  // often it is billed gives way to one that does.
  const interval = price.recurring?.interval;
  const byInterval = interval === "month" ? "Monthly Plan" : interval === "year" ? "Yearly Plan" : null;
  return given && (billingInterval(given) || !byInterval) ? given : byInterval;
}

/**
 * RA-6968 — extracts the subscription id from an Invoice using the 2026-05-27
 * API shape. The root `invoice.subscription` field was removed; the linkage now
 * lives at `invoice.parent.subscription_details.subscription`. Returns null for
 * non-subscription (one-off) invoices.
 */
function subscriptionIdFromInvoice(invoice: Stripe.Invoice): string | null {
  const subRef = invoice.parent?.subscription_details?.subscription;
  if (!subRef) return null;
  return typeof subRef === "string" ? subRef : subRef.id;
}

/**
 * RA-6968 — the renewed subscription, for its item-level period end (the
 * 2026-05-27 API) and its named owner. Best-effort: returns null on any Stripe
 * failure so the caller's renewal write still applies.
 */
async function retrieveSubscriptionQuietly(
  subscriptionId: string,
): Promise<Stripe.Subscription | null> {
  try {
    return await stripe.subscriptions.retrieve(subscriptionId);
  } catch (err) {
    console.error(
      "[stripe-webhook] subscriptions.retrieve for renewal period failed (non-fatal):",
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}

function periodEndOf(subscription: Stripe.Subscription | null): Date | null {
  const periodEnd = subscription?.items?.data?.[0]?.current_period_end;
  return typeof periodEnd === "number" && periodEnd > 0
    ? new Date(periodEnd * 1000)
    : null;
}

export async function POST(request: NextRequest) {
  // Only Stripe calls this route, and it never sends the iOS shell's header, so
  // this never refuses a delivery. It is here for the repository's iOS check.
  const iosRejection = rejectIfIOSCapacitor(request);
  if (iosRejection) return iosRejection;

  const body = await request.text();
  const hdrs = await headers();
  const signature = hdrs.get("stripe-signature");

  if (!signature) {
    return apiError(request, {
      code: "VALIDATION",
      message: "No signature",
      status: 400,
    });
  }

  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) {
    return apiError(request, {
      code: "INTERNAL",
      message: "Webhook secret not configured",
      status: 500,
      stage: "stripe-webhook:config",
    });
  }

  let delivered: Stripe.Event;

  try {
    delivered = stripe.webhooks.constructEvent(body, signature, webhookSecret);
  } catch {
    return apiError(request, {
      code: "VALIDATION",
      message: "Invalid signature",
      status: 400,
    });
  }

  // RA-8860: nothing is written or acted on until Stripe returns this event,
  // and everything below reads Stripe's copy, never the posted body.
  const confirmation = await confirmStripeEvent(request, delivered, {
    stage: "stripe-webhook:confirm",
  });
  if (!confirmation.ok) return confirmation.response;
  const event = confirmation.event;

  // RA-913: Event deduplication — Stripe retries webhooks for up to 72h.
  // Record the event ID before processing; bail out silently if already seen.
  // RA-6962 (review): set true when a FAILED/stale-PENDING row is reprocessed,
  // so the money-path handlers re-apply their idempotent state writes even when
  // their inner SubscriptionEvent dedupe reports the event as already seen.
  let reprocessing = false;
  // RA-8950: read the row first. A redelivery then never calls create(), which
  // Prisma logs as "Unique constraint failed" even when the P2002 is caught.
  // create() stays the atomic claim for a new event, and its P2002 catch still
  // covers two deliveries racing past this read. A failed read counts as "no
  // row", so the claim decides exactly as before.
  const readEventRow = async (): Promise<{
    status: string;
    createdAt: Date;
  } | null> => {
    try {
      return (
        (await prisma.stripeWebhookEvent.findUnique({
          where: { stripeEventId: event.id },
          select: { status: true, createdAt: true },
        })) ?? null
      );
    } catch {
      return null;
    }
  };
  let existing = await readEventRow();
  let duplicate = existing !== null;
  if (!duplicate) {
    try {
      await prisma.stripeWebhookEvent.create({
        data: {
          stripeEventId: event.id,
          eventType: event.type,
          eventData: JSON.stringify(event.data.object),
          status: "PENDING",
        },
      });
    } catch (err: unknown) {
      // P2002 = unique constraint violation — another delivery claimed the
      // event between the read above and this insert.
      if (
        typeof err === "object" &&
        err !== null &&
        "code" in err &&
        (err as { code: string }).code === "P2002"
      ) {
        duplicate = true;
        existing = await readEventRow();
      } else {
        // Any other DB error — still attempt processing (don't block on audit table)
        console.error("[Stripe] Failed to record webhook event:", event.id);
      }
    }
  }

  if (duplicate) {
    // RA-6962: a duplicate row is NOT always a "successfully processed"
    // event. Inspect the existing row's status before acknowledging:
    //   - FAILED               → a prior delivery threw; reprocess.
    //   - PENDING & stale(>5m) → a prior delivery crashed before COMPLETED;
    //                            reprocess (the handlers are idempotent:
    //                            event-id dedupe + atomic guards).
    //   - COMPLETED / SKIPPED / fresh-PENDING → genuinely already handled or
    //                            in-flight; acknowledge 200 without reprocessing.
    const STALE_PENDING_MS = 5 * 60 * 1000;
    const isStalePending =
      existing?.status === "PENDING" &&
      Date.now() - existing.createdAt.getTime() > STALE_PENDING_MS;
    const shouldReprocess = existing?.status === "FAILED" || isStalePending;

    if (!shouldReprocess) {
      // Already COMPLETED/SKIPPED, or a fresh PENDING delivery is in flight.
      // Acknowledge without touching the row so a COMPLETED audit trail is
      // preserved and Stripe stops retrying.
      return NextResponse.json({ received: true });
    }

    // Flip the row back to PENDING and fall through to the processing switch
    // below. RA-1302 — log if the audit update itself fails so operators
    // keep a trail, but do not block reprocessing on it.
    reprocessing = true;
    await prisma.stripeWebhookEvent
      .updateMany({
        where: { stripeEventId: event.id },
        data: { status: "PENDING", errorMessage: null },
      })
      .catch((auditErr) => {
        console.error(
          `[Stripe] Audit reset FAILED for reprocessed event ${event.id}:`,
          auditErr instanceof Error ? auditErr.message : auditErr,
        );
      });
  }

  try {
    switch (event.type) {
      case "checkout.session.completed": {
        await handleCheckoutCompleted(event, reprocessing);
        break;
      }

      case "customer.subscription.created": {
        // RA-907: In SDK v19 / API 2025-10-29.clover, current_period_end lives on
        // the SubscriptionItem, not the Subscription root.
        const subscription = event.data.object as Stripe.Subscription;

        // RA-6920 B0 — a recurring add-on subscription must NOT flip the user's
        // base-plan fields (that would overwrite subscriptionId). Route it to
        // the entitlement toggle and stop.
        if (await applyRecurringAddonSubscription(subscription)) break;

        // RA-8431: the event only says which subscription to look at. A
        // subscription Stripe reads as running now activates the customer; any
        // other reading applies only to an account already holding it.
        if (!subscription.customer) break;
        const owner = subscription.metadata?.userId;
        // A subscription that names its owner activates that user only, never
        // another holder of the same customer id.
        const customer = {
          stripeCustomerId: subscription.customer as string,
          ...(owner ? { id: owner } : {}),
        };
        const reading = await readAccountThenStripe(subscription.id, () =>
          prisma.user.findFirst({ where: customer, select: ACCOUNT_FIELDS }),
        );
        if (reading?.status !== "ACTIVE") {
          if (!reading) {
            // RA-1306: loud log when the event names an unknown customer.
            warnIfZeroRows({ count: 0 }, "stripe.subscription.created", {
              customerId: subscription.customer,
              subscriptionId: subscription.id,
            });
          }
          await handleSubscriptionUpdated(event, reprocessing);
          break;
        }
        // A late created for an older subscription never takes the account
        // from a newer one it holds (the one owner decides).
        const decision = await maySubscriptionTakeAccount(
          reading.account,
          reading.subscription,
          true,
          readHeldSubscription,
        );
        if (!decision.take) {
          console.warn(
            "[stripe-webhook] customer.subscription.created leaves the held subscription in place",
            {
              eventId: event.id,
              userId: reading.account.id,
              eventSubscriptionId: subscription.id,
              currentSubscriptionId: reading.account.subscriptionId,
              reason: decision.reason,
            },
          );
          break;
        }
        const subscriptionEndsAt =
          periodEndOf(reading.subscription) ?? undefined;
        const subscriptionPlan = derivePlanNameFromSubscription(
          reading.subscription,
        );
        await writeCurrentStatus(event, reading, customer, {
          subscriptionId: subscription.id,
          subscriptionPlan: subscriptionPlan ?? undefined,
          subscriptionEndsAt,
          nextBillingDate: subscriptionEndsAt,
          creditsRemaining: 999999,
        }, decision.held);
        break;
      }

      case "customer.subscription.updated": {
        const updatedSub = event.data.object as Stripe.Subscription;
        // RA-6920 B0 — toggle the add-on entitlement (active on active/trialing,
        // inactive otherwise) and stop before the base-plan handler.
        if (await applyRecurringAddonSubscription(updatedSub)) break;
        await handleSubscriptionUpdated(event, reprocessing);
        break;
      }

      case "customer.subscription.deleted": {
        const deletedSub = event.data.object as Stripe.Subscription;
        // RA-6920 B0 — clearing the add-on entitlement must not fall through to
        // handleSubscriptionDeleted, whose email fallback would cancel the
        // user's unrelated BASE subscription.
        if (await applyRecurringAddonSubscription(deletedSub)) break;
        await handleSubscriptionDeleted(event, reprocessing);
        break;
      }

      case "invoice.payment_succeeded": {
        // RA-6968: the pinned 2026-05-27 API removed the root
        // `invoice.subscription` field — the linkage now lives at
        // invoice.parent.subscription_details.subscription. Reading the old
        // field returned undefined, so renewals silently never refreshed the
        // billing dates or credits.
        const invoice = event.data.object as Stripe.Invoice;
        const invoiceSubscriptionId = subscriptionIdFromInvoice(invoice);

        if (invoiceSubscriptionId) {
          // Prefer the subscription item-level current_period_end (the canonical
          // next-renewal boundary in this API, matching the
          // customer.subscription.created / .updated handlers). Fall back to the
          // invoice's own period_end when the retrieve is unavailable so the
          // renewal write still refreshes nextBillingDate.
          const renewed = await retrieveSubscriptionQuietly(invoiceSubscriptionId);
          const nextBillingDate =
            periodEndOf(renewed) ?? new Date(invoice.period_end * 1000);
          // A subscription naming its owner renews only that user.
          const renewedOwner = renewed?.metadata?.userId;

          await prisma.user.updateMany({
            where: {
              subscriptionId: invoiceSubscriptionId,
              ...(renewedOwner ? { id: renewedOwner } : {}),
            },
            data: {
              lastBillingDate: new Date(),
              nextBillingDate,
              creditsRemaining: 999999,
            },
          });
        }
        break;
      }

      case "invoice.payment_failed": {
        // RA-6968: same removed-field fix — resolve the subscription from
        // parent.subscription_details so a failed renewal actually flips the
        // user to PAST_DUE instead of silently no-oping.
        const failedInvoice = event.data.object as Stripe.Invoice;
        const failedSubscriptionId = subscriptionIdFromInvoice(failedInvoice);

        if (failedSubscriptionId) {
          // RA-8431: a failed invoice can arrive late, so the status written is
          // the one the subscription has now.
          const reading = await readAccountThenStripe(failedSubscriptionId, () =>
            prisma.user.findFirst({
              where: { subscriptionId: failedSubscriptionId },
              select: ACCOUNT_FIELDS,
            }),
          );
          // A failed payment never reopens a cancelled account.
          if (reading?.status && reading.account.subscriptionStatus !== "CANCELED") {
            await writeCurrentStatus(
              event,
              reading,
              { subscriptionId: failedSubscriptionId },
              {},
            );
          }
          await tellHolderPaymentFailed(failedInvoice, failedSubscriptionId);
        }
        break;
      }

      case "payment_intent.succeeded": {
        const paymentIntent = event.data.object as Stripe.PaymentIntent;

        // P1-MNY-01 — with Connect invoice payments on, a firm's invoice is
        // paid on the firm's own connected account and reconciled by the
        // Connect webhook. An invoice PaymentIntent arriving HERE is money in
        // RestoreAssist's own account: never mark the invoice paid from it.
        // Recorded SKIPPED, logged and raised with the business; 200 so Stripe
        // does not retry a payment that retrying cannot fix.
        if (
          isInvoiceOnlinePaymentEnabled() &&
          (paymentIntent.metadata?.invoiceId ||
            paymentIntent.metadata?.type === "invoice")
        ) {
          console.error(
            "[stripe-webhook] platform-account invoice PaymentIntent refused (Connect invoice payments are on)",
            {
              eventId: event.id,
              paymentIntentId: paymentIntent.id,
              invoiceId: paymentIntent.metadata?.invoiceId ?? null,
            },
          );
          await raiseUnrecordedPayment(paymentIntent, undefined);
          await prisma.stripeWebhookEvent.updateMany({
            where: { stripeEventId: event.id },
            data: {
              status: "SKIPPED",
              processedAt: new Date(),
              errorMessage:
                "Invoice payment on the platform account refused: Connect invoice payments are on",
            },
          });
          return NextResponse.json({
            received: true,
            warning: "platform_invoice_payment_refused",
          });
        }

        const result = await reconcileInvoicePaymentIntent(event, paymentIntent);

        if (result.kind === "no-restoreassist-metadata") {
          // RA-8950 — e.g. a subscription invoice's PaymentIntent, which Stripe
          // creates with no metadata. The subscription itself is handled by
          // checkout.session.completed and the invoice.* / subscription events;
          // there is nothing to reconcile here. 200 so Stripe stops retrying,
          // and the row closed SKIPPED with the reason, never left PENDING.
          // The write is not swallowed: if it fails, the catch below marks
          // the row FAILED and answers 500, so the retry reprocesses it rather
          // than meeting a fresh PENDING row and being dropped.
          await prisma.stripeWebhookEvent.updateMany({
            where: { stripeEventId: event.id },
            data: {
              status: "SKIPPED",
              processedAt: new Date(),
              errorMessage:
                "PaymentIntent carries no RestoreAssist metadata: not a RestoreAssist invoice payment (for example a subscription invoice)",
            },
          });
          return NextResponse.json({ received: true });
        }

        if (result.kind === "missing-invoice-id") {
          // RA-8950 — mark the row FAILED so Stripe's retry reprocesses it. Left
          // PENDING, a retry inside five minutes was acknowledged and dropped.
          // If this write fails, the catch below writes FAILED again (500).
          await prisma.stripeWebhookEvent.updateMany({
            where: { stripeEventId: event.id },
            data: {
              status: "FAILED",
              errorMessage: "Missing invoiceId metadata",
            },
          });
          return apiError(request, {
            code: "VALIDATION",
            message: "Missing invoiceId metadata",
            status: 400,
          });
        }

        if (result.kind === "orphan") {
          return NextResponse.json({
            received: true,
            warning: "orphaned_invoice_id",
          });
        }

        break;
      }

      case "customer.subscription.trial_will_end": {
        // Fires ~3 days before trial ends. Flag on the user so the UI can
        // show an in-app banner and a cron can send a reminder email.
        // We intentionally do NOT change subscriptionStatus here — user is
        // still on TRIAL until the period actually ends.
        const trialingSub = event.data.object as Stripe.Subscription;
        const trialEndsAt = trialingSub.trial_end
          ? new Date(trialingSub.trial_end * 1000)
          : null;

        if (trialingSub.customer && trialEndsAt) {
          const trialOwner = trialingSub.metadata?.userId;
          await prisma.user.updateMany({
            where: {
              stripeCustomerId: trialingSub.customer as string,
              ...(trialOwner ? { id: trialOwner } : {}),
            },
            data: { trialEndsAt },
          });
        }
        break;
      }

      case "customer.updated": {
        // Keep our cached email in sync if the user changes it in Stripe.
        // Email is not the canonical identifier (stripeCustomerId is), but
        // out-of-sync email can break billing notifications.
        const updatedCustomer = event.data.object as Stripe.Customer;
        if (updatedCustomer.email && updatedCustomer.id) {
          const where = { stripeCustomerId: updatedCustomer.id };
          const data = { email: updatedCustomer.email };
          await prisma.$transaction(async (tx) => {
            await linkAcceptedInvites(tx, where);
            await tx.user.updateMany({ where, data });
          });
        }
        break;
      }

      case "charge.refunded": {
        // RA-6965 / RA-6939 — scoped revocation. A refunded charge only warrants
        // subscription revocation when it resolves (via the Invoice Payments API)
        // to a SUBSCRIPTION INVOICE whose parent.subscription_details carries a
        // subscription. A refunded one-time addon/lifetime charge on a customer
        // who also holds an active subscription must NOT cancel that
        // subscription. Partial refunds are ignored (require full refund).
        await handleChargeRefunded(event);
        break;
      }

      default:
        // Unhandled event types are silently ignored
        break;
    }

    // Mark event as processed
    await prisma.stripeWebhookEvent
      .updateMany({
        where: { stripeEventId: event.id },
        data: { status: "COMPLETED", processedAt: new Date() },
      })
      .catch(() => {
        // Non-fatal — audit update failure doesn't block the response
      });

    return NextResponse.json({ received: true });
  } catch (error) {
    // Mark event as failed for retry visibility.
    // RA-1302 — if the audit update itself fails, log both errors. Otherwise
    // operators see "Stripe retried this event 10 times" with no trail of
    // WHY processing failed or whether the audit write also broke.
    const processingError = error;
    await prisma.stripeWebhookEvent
      .updateMany({
        where: { stripeEventId: event.id },
        data: {
          status: "FAILED",
          errorMessage:
            processingError instanceof Error
              ? processingError.message
              : "Unknown error",
        },
      })
      .catch((auditErr) => {
        console.error(
          `[Stripe] Audit update FAILED for failed event ${event.id}. Original error:`,
          processingError instanceof Error
            ? processingError.message
            : processingError,
        );
        console.error(
          `[Stripe] Audit update error:`,
          auditErr instanceof Error ? auditErr.message : auditErr,
        );
      });

    // F1 (release gate) — an ORDINARY processing failure, where the audit
    // write above succeeds, previously left no console output at all: the two
    // console.error calls sit inside the audit `.catch()` and fire only on the
    // rare double failure. Vercel Observability cannot see the
    // `StripeWebhookEvent.status = 'FAILED'` row, so the only observable
    // signal was a bare HTTP 500 carrying neither the Stripe event id nor the
    // error. Routing through `apiError` — the same helper this handler's other
    // error paths already use — emits the structured `[error]` line that an
    // alert rule can match on `stage`, and carries the event id with it.
    return apiError(request, {
      code: "INTERNAL",
      message: "Webhook processing failed",
      status: 500,
      err: processingError,
      stage: "stripe-webhook:processing",
      context: { stripeEventId: event.id, eventType: event.type },
    });
  }
}

/** What a status write needs to know about the account before Stripe is asked. */
const ACCOUNT_FIELDS = {
  id: true,
  subscriptionId: true,
  subscriptionStatus: true,
  subscriptionEndsAt: true,
} as const;

type AccountBefore = {
  id: string;
  subscriptionId: string | null;
  subscriptionStatus: SubscriptionStatus | null;
  subscriptionEndsAt: Date | null;
};

/**
 * RA-8431 - the one place this webhook learns a subscription's status: from the
 * subscription Stripe holds now, never from an event's snapshot, so delivery
 * order cannot decide an account. The account is read first, so a write can
 * tell whether it changed while Stripe was being asked.
 *
 * Returns null, without asking Stripe, when there is no account to change. A
 * failed Stripe read throws: nothing is written and the delivery is retried.
 * A null status means "leave the stored status alone".
 */
async function readAccountThenStripe<A extends AccountBefore>(
  subscriptionId: string,
  findAccount: () => Promise<A | null>,
): Promise<{
  account: A;
  subscription: Stripe.Subscription;
  status: StripeDerivedStatus | null;
} | null> {
  const account = await findAccount();
  if (!account) return null;
  const subscription = await stripe.subscriptions.retrieve(subscriptionId);
  const mapped = subscriptionStatusFromStripe(subscription);
  // A subscription naming another owner never activates this account;
  // a downgrade still applies.
  const status =
    mapped === "ACTIVE" && !ownerAllows(subscription, account.id)
      ? null
      : mapped;
  return { account, subscription, status };
}

/** Reads the subscription an account holds now, for the one take-the-account rule. */
const readHeldSubscription = (subscriptionId: string) =>
  stripe.subscriptions.retrieve(subscriptionId);

/**
 * The account's status is as it was read, or already what is about to be
 * written (a sibling delivery got there with the same answer).
 */
function statusUnchanged(
  before: SubscriptionStatus | null,
  next: SubscriptionStatus,
): Prisma.UserWhereInput {
  return { OR: [{ subscriptionStatus: before }, { subscriptionStatus: next }] };
}

/**
 * The same for the end of the period paid for. A delivery that was slow to ask
 * or to write must not put an earlier end back over a renewal.
 */
function endUnchanged(before: Date | null, next: Date): Prisma.UserWhereInput {
  return { OR: [{ subscriptionEndsAt: before }, { subscriptionEndsAt: next }] };
}

class AccountChanged extends Error {
  constructor(userId: string) {
    super(
      `account ${userId} changed while Stripe was being read; retry the delivery`,
    );
  }
}

/**
 * Writes the status just read from Stripe, only while the account is still as
 * it was before that read. Otherwise the delivery fails and Stripe sends it
 * again, to be decided afresh. Returns the status the account had: that which
 * was read, or the new one when a sibling delivery had already written it.
 */
async function applyCurrentStatus(
  db: Pick<Prisma.TransactionClient, "user">,
  reading: {
    account: AccountBefore;
    subscription: Stripe.Subscription | null;
    status: StripeDerivedStatus | null;
  },
  where: Prisma.UserWhereInput,
  data: Omit<Prisma.UserUpdateManyMutationInput, "subscriptionStatus"> & {
    subscriptionId?: string;
    subscriptionEndsAt?: Date;
  },
): Promise<SubscriptionStatus | null> {
  const { account, subscription, status } = reading;
  const end = data.subscriptionEndsAt ? [endUnchanged(account.subscriptionEndsAt, data.subscriptionEndsAt)] : [];
  const write = async (unchanged: Prisma.UserWhereInput[]) => {
    const { count } = await db.user.updateMany({
      where: { ...where, AND: [...unchanged, ...end] },
      data: { ...data, subscriptionStatus: status ?? undefined },
    });
    return count > 0;
  };
  const asRead = [
    ...(subscription ? [{ subscriptionId: account.subscriptionId }] : []),
    ...(status ? [{ subscriptionStatus: account.subscriptionStatus }] : []),
  ];
  if (await write(asRead)) return account.subscriptionStatus;
  const orWritten = [
    ...(subscription
      ? [{ OR: [{ subscriptionId: account.subscriptionId }, { subscriptionId: subscription.id }] }]
      : []),
    ...(status ? [statusUnchanged(account.subscriptionStatus, status)] : []),
  ];
  if (asRead.length > 0 && (await write(orWritten))) return status ?? account.subscriptionStatus;
  throw new AccountChanged(account.id);
}

/** When Stripe made an event. */
const madeAt = (event: Stripe.Event) => (event.created ? new Date(event.created * 1000) : null);

/** That write, with its entry in the history in the same commit. */
async function writeCurrentStatus(
  event: Stripe.Event,
  reading: Parameters<typeof applyCurrentStatus>[1],
  where: Prisma.UserWhereInput,
  data: Parameters<typeof applyCurrentStatus>[3],
  replaced?: Stripe.Subscription,
): Promise<void> {
  const { account, subscription, status } = reading;
  await prisma.$transaction(async (tx) => {
    const from = await applyCurrentStatus(tx, reading, where, data);
    await recordChange(tx, {
      userId: account.id,
      from,
      to: status ?? from,
      subscription,
      sameSubscription: account.subscriptionId === subscription?.id,
      replaced: from === account.subscriptionStatus ? replaced : null,
      stripeEventId: event.id,
      eventAt: madeAt(event),
    });
  });
}

/**
 * SP-3 T7 — checkout.session.completed handler.
 *
 * Records the checkout and writes a SubscriptionEvent row, deduping on
 * stripeEventId. The account becomes ACTIVE, with unlimited credits, only when
 * Stripe reads the subscription as running now (RA-8431). A failed Stripe read
 * fails the delivery so Stripe retries it. Preserves the pre-existing
 * behaviour from RA-907 / RA-1261 / RA-1306: period end, plan-name derivation,
 * and the best-effort branded activation receipt email.
 *
 * Exported so unit tests can call it directly with synthetic events.
 */
export async function handleCheckoutCompleted(
  event: Stripe.Event,
  reprocessing = false,
) {
  const session = event.data.object as Stripe.Checkout.Session;

  // F4 / R4 — one-time (payment-mode) fulfillment now happens HERE on the
  // webhook, browser-independent. Replay-safety comes from the StripeWebhookEvent
  // event-id dedupe at the top of POST plus the helpers' own idempotency.
  if (session.mode === "payment") {
    if (session.metadata?.type === "lifetime") {
      await fulfillLifetimeFromSession(session);
    } else if (session.metadata?.type === "addon") {
      await fulfillAddonFromSession(session);
    }
    return;
  }

  // Recurring add-on checkout (BOOKKEEPING / VOICE / …) — grant FeatureEntitlement
  // and STOP before base-plan activation (which would overwrite User.subscriptionId
  // with the add-on subscription). Same upsert as customer.subscription.* handlers.
  if (
    session.mode === "subscription" &&
    session.metadata?.type === "addon_subscription"
  ) {
    await fulfillRecurringAddonFromSession(session);
    return;
  }

  if (session.mode !== "subscription") return;

  const metadataUserId = session.metadata?.userId ?? null;
  const tier = session.metadata?.tier ?? null;
  const customerId =
    typeof session.customer === "string" ? session.customer : null;
  const subscriptionId =
    typeof session.subscription === "string" ? session.subscription : null;

  if (!metadataUserId) {
    console.error(
      "[stripe-webhook] checkout.session.completed missing metadata.userId",
      event.id,
    );
    return;
  }

  // RA-8431: read Stripe before anything is recorded, so a failed read leaves
  // nothing behind and the retry is a first delivery again.
  const findAccount = () =>
    prisma.user.findUnique({
      where: { id: metadataUserId },
      select: ACCOUNT_FIELDS,
    });
  // A session with no subscription gives nothing to read, so no status.
  const reading = subscriptionId
    ? await readAccountThenStripe(subscriptionId, findAccount)
    : await findAccount().then(
        (account) => account && { account, subscription: null, status: null },
      );
  if (!reading) {
    warnIfZeroRows({ count: 0 }, "stripe.checkout.completed.activate", {
      customerId,
      subscriptionId,
      userId: metadataUserId,
    });
    return;
  }
  const { account, subscription, status } = reading;
  // The session names this user; a subscription naming another user is never
  // recorded against them.
  if (subscription && !ownerAllows(subscription, metadataUserId)) {
    console.error(
      "[stripe-webhook] checkout.session.completed subscription names another user",
      event.id,
    );
    return;
  }
  const live = status === "ACTIVE";
  const subscriptionEndsAt = periodEndOf(subscription);
  const subscriptionPlan = subscription
    ? derivePlanNameFromSubscription(subscription)
    : null;
  // RA-8707 / RA-8431: whether this subscription may replace the one the
  // account holds is decided by the one owner, before anything is recorded. A
  // retried old session never takes the account from a newer running plan.
  const decision = subscription
    ? await maySubscriptionTakeAccount(account, subscription, live, readHeldSubscription)
    : null;
  const keepsHeld = decision?.take === false;
  const replaced = decision?.take ? decision.held : undefined;

  let dedupedReplay = false;
  if (keepsHeld) {
    // Nothing about the plan changes, so no history row says it did.
    console.warn(
      "[stripe-webhook] checkout.session.completed leaves the held subscription in place",
      {
        eventId: event.id,
        userId: metadataUserId,
        eventSubscriptionId: subscriptionId,
        currentSubscriptionId: account.subscriptionId,
      },
    );
  } else {
    // The history and the account are saved together or not at all: an entry
    // that stood alone would say a subscription began when none did.
    const replay = new Error("already recorded");
    try {
      await prisma.$transaction(async (tx) => {
        // RA-6962 (review): on a genuine reprocess (the OUTER webhook row was
        // FAILED/stale) this delivery may be on record already. The writes
        // below are idempotent, so they are still applied. Only a NORMAL
        // replay (not a reprocess) stops here.
        dedupedReplay = !!(await tx.subscriptionEvent.findUnique({
          where: { stripeEventId: event.id },
          select: { id: true },
        }));
        if (dedupedReplay && !reprocessing) throw replay;

        const from = await applyCurrentStatus(
          tx,
          reading,
          { id: metadataUserId },
          {
            stripeCustomerId: customerId ?? undefined,
            subscriptionId: subscriptionId ?? undefined,
            subscriptionPlan: subscriptionPlan ?? tier ?? undefined,
            subscriptionEndsAt: subscriptionEndsAt ?? undefined,
            nextBillingDate: subscriptionEndsAt ?? undefined,
            lastBillingDate: new Date(),
            creditsRemaining: live ? 999999 : undefined,
          },
        );
        await recordChange(tx, {
          userId: metadataUserId,
          from,
          to: status ?? from,
          subscription,
          sameSubscription: account.subscriptionId === subscriptionId,
          replaced: from === account.subscriptionStatus ? replaced : null,
          stripeEventId: event.id,
          eventAt: madeAt(event),
          details: { tier, sessionId: session.id },
        });

        // RA-6962: the advertised first-signup bonus (+10 reports), exactly
        // once: signupBonusApplied makes a replay, or a reactivation by someone
        // who has had it, a no-op. Nothing else grants it. RA-8431 (round 3
        // ruling): only a checkout that activates the account does. It is saved
        // with the activation, so a try that fails here leaves nothing behind
        // and the next one is a first delivery again, receipt included.
        if (live) {
          await tx.user.updateMany({
            where: { id: metadataUserId, signupBonusApplied: false },
            data: {
              addonReports: { increment: PRICING_CONFIG.pricing.monthly.signupBonus },
              signupBonusApplied: true,
            },
          });
        }
      });
    } catch (error) {
      if (error === replay) return;
      throw error;
    }
  }

  // RA-6962 (review): on a reprocess of an already-recorded event the
  // idempotent state writes above have been re-applied; skip the
  // non-idempotent activation receipt so a duplicate email is not sent. A
  // checkout that activated nothing gets no activation receipt.
  if (dedupedReplay || !live || keepsHeld) return;

  // RA-1261: best-effort branded activation receipt.
  try {
    const user = await prisma.user.findUnique({
      where: { id: metadataUserId },
      select: { id: true, name: true, email: true },
    });
    if (user?.email) {
      const amountTotal = session.amount_total ?? 0;
      const baseUrl = process.env.NEXTAUTH_URL ?? "https://restoreassist.app";
      void sendSubscriptionActivatedEmail({
        recipientEmail: user.email,
        recipientName: user.name ?? "there",
        planName: subscriptionPlan ?? tier ?? "RestoreAssist",
        amount: amountTotal / 100,
        currency: (session.currency ?? "aud").toUpperCase(),
        invoiceUrl:
          typeof session.invoice === "string"
            ? null
            : (session.invoice?.hosted_invoice_url ?? null),
        dashboardUrl: `${baseUrl}/dashboard`,
        nextBillingDate: subscriptionEndsAt ?? new Date(),
      });
    }
  } catch (err) {
    console.error(
      "[stripe-webhook] activation email lookup/send failed (non-fatal):",
      err,
    );
  }
}

/**
 * RA-6920 B0 — Recurring add-on subscription lifecycle → FeatureEntitlement.
 *
 * Implementation lives in `lib/billing/fulfill-recurring-addon.ts` so the
 * webhook, checkout.session.completed, and browser verify paths share one
 * upsert. Re-exported here so existing unit tests keep importing from route.
 */
export const handleRecurringAddonSubscription = applyRecurringAddonSubscription;

/**
 * SP-3 T8 — customer.subscription.updated handler.
 *
 * Reads the status of the subscription Stripe holds now (RA-8431; the event
 * only names it), maps it to our internal enum, and
 * flips User.subscriptionStatus only if the mapped value differs from
 * the user's current status. No-op when unchanged (avoids spurious
 * SubscriptionEvent rows). Dedupes by stripeEventId.
 *
 * Preserves the pre-existing RA-907/RA-893 behaviour of refreshing
 * subscriptionEndsAt and nextBillingDate from the SubscriptionItem's
 * current_period_end when available.
 */
export async function handleSubscriptionUpdated(
  event: Stripe.Event,
  reprocessing = false,
) {
  const { id: subscriptionId } = event.data.object as Stripe.Subscription;

  // RA-8431: the one owner (lib/billing/stripe-status.ts) decides; null = no change.
  const reading = await readAccountThenStripe(subscriptionId, () =>
    prisma.user.findFirst({
      where: { subscriptionId },
      select: ACCOUNT_FIELDS,
    }),
  );
  if (!reading?.status) return;
  const { account: user, subscription: sub, status: mapped } = reading;

  // Preserve RA-907/RA-893: refresh period-end fields if present.
  const subscriptionEndsAt = periodEndOf(sub) ?? undefined;

  if (mapped === user.subscriptionStatus) {
    // trialing -> active is ACTIVE -> ACTIVE here, but the period end moves from the
    // trial end to the first paid period. Without it the integration gate
    // (subscriptionEndsAt < now) shuts the day a Founding Trial starts paying.
    if (
      mapped === "ACTIVE" &&
      subscriptionEndsAt &&
      user.subscriptionEndsAt?.getTime() !== subscriptionEndsAt.getTime()
    ) {
      await writeIfStillHeld(prisma, {
        userId: user.id,
        heldSubscriptionId: subscriptionId,
        eventSubscriptionId: subscriptionId,
        statusRead: { before: user.subscriptionStatus, next: mapped },
        endRead: { before: user.subscriptionEndsAt, next: subscriptionEndsAt },
        data: { subscriptionEndsAt, nextBillingDate: subscriptionEndsAt },
      });
    }
    return;
  }

  await recordAndApply(
    {
      userId: user.id,
      to: mapped,
      subscription: sub,
      sameSubscription: true,
      stripeEventId: event.id,
      eventAt: madeAt(event),
    },
    reprocessing,
    (db) =>
      writeIfStillHeld(db, {
        userId: user.id,
        heldSubscriptionId: subscriptionId,
        eventSubscriptionId: subscriptionId,
        statusRead: { before: user.subscriptionStatus, next: mapped },
        endRead: subscriptionEndsAt && { before: user.subscriptionEndsAt, next: subscriptionEndsAt },
        data: {
          subscriptionStatus: mapped,
          subscriptionEndsAt,
          nextBillingDate: subscriptionEndsAt,
        },
      }),
  );
}

/**
 * A subscription as the end-of-plan owner needs it: Stripe's copy when there
 * is one, or only its id when Stripe no longer knows it (resource_missing).
 * The holder rule is isProvenHolder (lib/billing/live-base-subscription.ts),
 * the same one that decides who is told; do not write the comparison again.
 */
export type PlanSubscription = HeldSubscription;

export type DowngradeOutcome =
  /** `from` is the status the account had when it was written. */
  | { applied: true; from: SubscriptionStatus | null }
  | {
      applied: false;
      reason:
        | "user-not-found"
        | "holds-another-subscription"
        | "names-another-user"
        | "not-proven-base-plan"
        | "changed-during-write";
      currentSubscriptionId: string | null;
    };

type UserDb = Pick<Prisma.TransactionClient, "user">;

/**
 * RA-8707 - the one write for "a Stripe event changes this user". It applies
 * only while the user still has the subscription id the caller read, so a user
 * who moves to another subscription between the read and the write is left
 * alone. A refusal is logged with both ids.
 *
 * RA-8431: a status read from Stripe also passes `statusRead`; if the account's
 * status moved during that read, this throws so the delivery is retried.
 */
async function writeIfStillHeld(
  db: UserDb,
  write: {
    userId: string;
    heldSubscriptionId: string | null;
    eventSubscriptionId: string;
    statusRead: { before: SubscriptionStatus | null; next: SubscriptionStatus };
    /** The same, when the write moves the end of the period paid for. */
    endRead?: { before: Date | null; next: Date };
    data: Prisma.UserUpdateInput;
  },
): Promise<DowngradeOutcome> {
  const { userId, heldSubscriptionId, eventSubscriptionId, statusRead, endRead, data } =
    write;
  const writeOver = async (status: SubscriptionStatus | null) => {
    try {
      await db.user.update({
        // `subscriptionId` is a unique column, so the unique-key slot cannot
        // take null; the AND filter can, and still makes the write conditional.
        where: {
          id: userId,
          AND: [
            { subscriptionId: heldSubscriptionId },
            { subscriptionStatus: status },
            ...(endRead ? [endUnchanged(endRead.before, endRead.next)] : []),
          ],
        },
        data,
      });
      return true;
    } catch (err: unknown) {
      // P2025: no row matched, so the account changed after the read.
      if (typeof err === "object" && err !== null && "code" in err && (err as { code?: string }).code === "P2025") {
        return false;
      }
      throw err;
    }
  };
  const { before, next } = statusRead;
  if (await writeOver(before)) return { applied: true, from: before };
  // A sibling delivery got there with the same answer.
  if (before !== next && (await writeOver(next))) return { applied: true, from: next };
  const now = await db.user
    .findFirst({ where: { id: userId }, select: { subscriptionId: true } })
    .catch(() => null);
  if (!now || now.subscriptionId === heldSubscriptionId) throw new AccountChanged(userId);
  const currentSubscriptionId = now.subscriptionId;
  console.warn(
    "[stripe] change refused - the user's subscription changed during the write",
    { userId, eventSubscriptionId, currentSubscriptionId },
  );
  return { applied: false, reason: "changed-during-write", currentSubscriptionId };
}

/** Thrown to roll a transaction back; never leaves recordAndApply. */
class ChangeRefused extends Error {
  constructor(readonly outcome: DowngradeOutcome) {
    super("subscription change refused");
  }
}

/**
 * RA-8707 - the history row and the change it describes commit together or not
 * at all, so a refused change leaves no row saying it happened. Returns null
 * for a repeat of an event that is already recorded.
 *
 * RA-6962 (review): the change is idempotent, so a genuine reprocess must
 * still apply it even when the event is already recorded.
 */
async function recordAndApply(
  entry: Omit<StatusChange, "from"> & { stripeEventId: string },
  reprocessing: boolean,
  apply: (db: Prisma.TransactionClient) => Promise<DowngradeOutcome>,
): Promise<DowngradeOutcome | null> {
  try {
    return await prisma.$transaction(async (tx) => {
      const recorded = await tx.subscriptionEvent.findUnique({
        where: { stripeEventId: entry.stripeEventId },
        select: { id: true },
      });
      if (recorded && !reprocessing) return null;
      const outcome = await apply(tx);
      if (!outcome.applied) throw new ChangeRefused(outcome);
      await recordChange(tx, { ...entry, from: outcome.from });
      return outcome;
    });
  } catch (err: unknown) {
    if (err instanceof ChangeRefused) return err.outcome;
    throw err;
  }
}

/**
 * Reads the user and applies the holder rule, writing nothing. Returns the id
 * on file when the user holds the subscription, otherwise the refusal.
 */
async function holderOf(
  userId: string,
  subscription: PlanSubscription,
  db: UserDb,
): Promise<
  | { holds: true; subscriptionId: string | null; status: SubscriptionStatus | null; endsAt: Date | null }
  | { holds: false; refusal: Extract<DowngradeOutcome, { applied: false }> }
> {
  const eventSubscriptionId = subscription.id;
  const held = await db.user.findFirst({
    where: { id: userId },
    select: { ...ACCOUNT_FIELDS, stripeCustomerId: true },
  });
  if (!held) {
    console.warn("[stripe] downgrade refused - no such user", {
      userId,
      eventSubscriptionId,
    });
    return {
      holds: false,
      refusal: {
        applied: false,
        reason: "user-not-found",
        currentSubscriptionId: null,
      },
    };
  }
  if (isProvenHolder(held, subscription)) {
    return {
      holds: true,
      subscriptionId: held.subscriptionId,
      status: held.subscriptionStatus,
      endsAt: held.subscriptionEndsAt,
    };
  }
  if (!ownerAllows(subscription, userId)) {
    console.warn("[stripe] downgrade refused - the subscription names another user", {
      userId,
      eventSubscriptionId,
    });
    return {
      holds: false,
      refusal: {
        applied: false,
        reason: "names-another-user",
        currentSubscriptionId: held.subscriptionId,
      },
    };
  }
  if (!held.subscriptionId) {
    // RA-8713: no plan on file and the subscription is not proven to be the
    // base plan (an add-on, or one Stripe could not give us). A person decides.
    reportError(
      new Error(
        "Plan not ended: the account has no plan on file and the subscription is not proven to be its base plan",
      ),
      { stage: "stripe-webhook:end-base-plan", userId, eventSubscriptionId },
    );
    return {
      holds: false,
      refusal: {
        applied: false,
        reason: "not-proven-base-plan",
        currentSubscriptionId: null,
      },
    };
  }
  console.warn(
    "[stripe] downgrade refused - the user holds a different subscription now",
    { userId, eventSubscriptionId, currentSubscriptionId: held.subscriptionId },
  );
  return {
    holds: false,
    refusal: {
      applied: false,
      reason: "holds-another-subscription",
      currentSubscriptionId: held.subscriptionId,
    },
  };
}

/**
 * Shared downgrade write. Flips a user to CANCELED and stamps the
 * cancellation time. Only endBasePlan calls it (RA-8708; a guard test,
 * end-base-plan-single-owner.test.ts, fails on any other caller).
 *
 * RA-8707: the caller must say which subscription the Stripe event is about.
 * The downgrade is refused (and logged with both ids) unless the user holds
 * that subscription now - see isProvenHolder. The write is conditional
 * on the id that was just read - see writeIfStillHeld.
 */
export async function downgradeUserToCanceled(
  userId: string,
  subscription: PlanSubscription,
  db: UserDb = prisma,
): Promise<DowngradeOutcome> {
  const eventSubscriptionId = subscription.id;
  const held = await holderOf(userId, subscription, db);
  if (!held.holds) return held.refusal;

  // One that has ended already keeps the day it did: a refund ends it, and
  // Stripe's own word of it follows.
  const now = new Date();
  const ended = held.status === "CANCELED" && held.endsAt && held.endsAt <= now ? held.endsAt : now;
  return writeIfStillHeld(db, {
    userId,
    heldSubscriptionId: held.subscriptionId,
    eventSubscriptionId,
    statusRead: { before: held.status, next: "CANCELED" },
    data: { subscriptionStatus: "CANCELED", subscriptionEndsAt: ended },
  });
}

/** Why a base plan is being ended. */
export type PlanEndCause =
  /** Stripe ended the subscription (customer.subscription.deleted). */
  | "stripe-ended"
  /** The nightly check found Stripe had ended it; the webhook was missed. */
  | "reconciled"
  /** A person fully refunded a payment of the plan. */
  | "refund";

function isResourceMissing(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: string }).code === "resource_missing"
  );
}

/**
 * RA-8709 - ends the refunded subscription in Stripe, so Stripe stops billing
 * it and stops reporting it as running. A subscription Stripe has already
 * ended, or no longer knows, counts as ended. Any other failure throws: the
 * delivery is recorded FAILED and Stripe sends it again.
 */
async function endInStripe(subscriptionId: string): Promise<void> {
  try {
    await stripe.subscriptions.cancel(subscriptionId);
  } catch (err) {
    // Stripe refuses to cancel a subscription that is already cancelled, or
    // that it no longer knows (resource_missing). Ask what it holds now.
    const now = await stripe.subscriptions
      .retrieve(subscriptionId)
      .catch((readErr) => (isResourceMissing(readErr) ? null : Promise.reject(err)));
    if (!now || now.status === "canceled") return;
    throw err;
  }
}

/**
 * RA-8708 - the one owner of "a base plan has ended". The Stripe deleted
 * event, the nightly Stripe check and a full refund all call it, and nothing
 * else calls downgradeUserToCanceled. In order:
 *
 * 1. The holder rule (isProvenHolder) decides whether this account is
 *    the one to change. A refusal changes nothing, here or in Stripe.
 * 2. A refund ends the subscription in Stripe first (RA-8709). If the write
 *    below then fails, Stripe's own "deleted" event finishes the job.
 * 3. The downgrade, its history row and the owed "plan ended" email commit
 *    together. An end no Stripe event reported is recorded once per
 *    subscription.
 * 4. Only an applied downgrade tells the holder, once per subscription
 *    (the ledger key is the subscription id), whichever path got there first.
 *
 * Returns null for a repeat of an event whose history row already exists.
 */
export async function endBasePlan(input: {
  userId: string;
  subscription: PlanSubscription;
  cause: PlanEndCause;
  history?: { stripeEventId: string; eventAt: Date | null; reprocessing: boolean };
}): Promise<DowngradeOutcome | null> {
  const { userId, subscription, cause, history } = input;

  if (cause === "refund") {
    const held = await holderOf(userId, subscription, prisma);
    if (!held.holds) return held.refusal;
    await endInStripe(subscription.id);
  }

  const end = async (db: Prisma.TransactionClient) => {
    const outcome = await downgradeUserToCanceled(userId, subscription, db);
    // RA-8705: owed in the same commit as the downgrade, so the retry job
    // can send it whatever stops the send below.
    if (outcome.applied) await queueEndedNotice(subscription, userId, db);
    return outcome;
  };
  const outcome = await recordAndApply(
    {
      userId,
      to: "CANCELED",
      subscription,
      sameSubscription: true,
      stripeEventId: history?.stripeEventId ?? `ended:${subscription.id}`,
      eventAt: history?.eventAt,
    },
    history?.reprocessing ?? true,
    end,
  );
  if (!outcome) return null;

  // RA-8711 (RA-8705 meets RA-8707): a refused downgrade means the account
  // does not hold this subscription now, so "your plan ended" would be false.
  if (outcome.applied) await tellHolderSubscriptionEnded(subscription, userId);
  else if (cause === "stripe-ended") reportEndedNoticeWithheld(subscription, userId);
  return outcome;
}

/**
 * Resolves the Stripe customer's email from a subscription event's customer
 * reference. Uses the expanded customer object when present, otherwise
 * retrieves it. Returns null when the customer is missing or deleted.
 */
async function customerEmailFromSubscription(
  sub: Stripe.Subscription,
): Promise<string | null> {
  const customer = sub.customer;
  if (!customer) return null;

  if (typeof customer === "object") {
    return "deleted" in customer && customer.deleted
      ? null
      : ((customer as Stripe.Customer).email ?? null);
  }

  const retrieved = await stripe.customers.retrieve(customer);
  if (retrieved.deleted) return null;
  return retrieved.email ?? null;
}

/**
 * SP-3 T8 — customer.subscription.deleted handler.
 *
 * Flips User.subscriptionStatus to CANCELED and writes a CANCELED
 * SubscriptionEvent. Dedupes by stripeEventId.
 *
 * RA-6939: the primary lookup is by local subscriptionId. When that misses
 * (e.g. the subscriptionId was never persisted), fall back to the Stripe
 * customer's email so the cancellation is not silently dropped — otherwise
 * the user keeps premium access after cancelling.
 */
export async function handleSubscriptionDeleted(
  event: Stripe.Event,
  reprocessing = false,
) {
  const sub = event.data.object as Stripe.Subscription;
  // subscriptionId is @unique: at most one account holds this subscription.
  let user = await prisma.user.findUnique({
    where: { subscriptionId: sub.id },
    select: { id: true },
  });

  if (!user) {
    const email = await customerEmailFromSubscription(sub).catch(() => null);
    if (email) {
      const byEmail = await prisma.user.findFirst({
        where: { email },
        select: { id: true, subscriptionId: true, stripeCustomerId: true },
      });
      // RA-8707: the email only says who the customer is, not which
      // subscription they hold. A customer who has moved to a new subscription
      // must not be cancelled (or given a CANCELED history row) because an
      // older one was deleted. Nor must one whose email matches while the
      // subscription names a different account.
      if (byEmail && !isProvenHolder(byEmail, sub)) {
        console.warn(
          "[stripe-webhook] customer.subscription.deleted ignored - the user matched by email does not hold this subscription",
          {
            eventId: event.id,
            userId: byEmail.id,
            deletedSubscriptionId: sub.id,
            currentSubscriptionId: byEmail.subscriptionId,
          },
        );
        // RA-8711: RA-8705 reports a withheld "subscription ended" notice.
        reportEndedNoticeWithheld(sub, byEmail.id);
        return;
      }
      user = byEmail;
    }
  }

  if (!user) return;

  // RA-8708: the one owner downgrades, records the history row and tells the
  // holder. Refusals are logged inside it with both ids.
  await endBasePlan({
    userId: user.id,
    subscription: sub,
    cause: "stripe-ended",
    history: { stripeEventId: event.id, eventAt: madeAt(event), reprocessing },
  });
}

/**
 * RA-6965 / RA-6939 — charge.refunded handler with subscription-scoped revocation.
 *
 * The pinned 2026-05-27 API removed `Charge.invoice` and `Charge.subscription`,
 * so the old charge -> invoice -> subscription path read dead fields and never
 * revoked. Follow Stripe's documented refund -> subscription path instead:
 *   charge.payment_intent
 *     -> invoicePayments.list({ payment: { payment_intent } })  (Invoice Payments API)
 *     -> InvoicePayment.invoice
 *     -> invoice.parent.subscription_details.subscription
 *
 * A full refund revokes access ONLY when the refunded charge resolves to a
 * SUBSCRIPTION invoice. A bare one-time PaymentIntent (addon / lifetime) has no
 * InvoicePayment, and a one-off invoice has no subscription linkage — both leave
 * the customer's subscription untouched. Partial refunds are ignored.
 *
 * RA-6976: the resolved invoice's subscription must also match the user's
 * CURRENT subscription id before revoking. Without this check, a late refund
 * on an invoice from a subscription the user has since cancelled and replaced
 * (re-subscribed) would revoke the unrelated current subscription.
 *
 * Exported so unit tests can drive it with synthetic events.
 */
export async function handleChargeRefunded(event: Stripe.Event) {
  const refundedCharge = event.data.object as Stripe.Charge;

  // Only full refunds revoke. Partial refunds leave access in place.
  if (!refundedCharge.refunded) return;

  const customerId =
    typeof refundedCharge.customer === "string"
      ? refundedCharge.customer
      : null;
  if (!customerId) return;

  const paymentIntentId =
    typeof refundedCharge.payment_intent === "string"
      ? refundedCharge.payment_intent
      : (refundedCharge.payment_intent?.id ?? null);

  // No PaymentIntent → no invoice linkage to resolve → treat as one-off.
  if (!paymentIntentId) {
    console.log(
      "[stripe-webhook] charge.refunded ignored — no payment_intent (one-off refund)",
      { eventId: event.id, chargeId: refundedCharge.id },
    );
    return;
  }

  // No invoice payment → a bare one-time charge (addon / lifetime PaymentIntent).
  const invoiceId = await resolveInvoiceIdForPaymentIntent(paymentIntentId);
  if (!invoiceId) {
    console.log(
      "[stripe-webhook] charge.refunded ignored — no invoice payment (one-off refund)",
      { eventId: event.id, chargeId: refundedCharge.id, paymentIntentId },
    );
    return;
  }

  // Invoiced but not subscription-linked → one-off invoiced refund.
  const invoice = await stripe.invoices.retrieve(invoiceId);
  const invoiceSubscriptionId = subscriptionIdFromInvoice(invoice);
  if (!invoiceSubscriptionId) {
    console.log(
      "[stripe-webhook] charge.refunded ignored — invoice not subscription-linked (one-off refund)",
      { eventId: event.id, chargeId: refundedCharge.id, invoiceId },
    );
    return;
  }

  // Subscription invoice refund — revoke the matching user's subscription.
  const user = await prisma.user.findFirst({
    where: { stripeCustomerId: customerId },
    select: { id: true },
  });
  if (!user) {
    console.error(
      "[stripe-webhook] charge.refunded — no user for stripeCustomerId",
      { eventId: event.id, customerId },
    );
    return;
  }

  // RA-6976 / RA-8707 / RA-8713: a refund can land on a subscription the
  // user has since replaced, or on an add-on. The holder rule inside the one
  // owner decides; it needs Stripe's copy of the subscription to tell a base
  // plan from an add-on when no plan id is on file.
  // RA-8709: when the refund ends the plan, the owner also ends the
  // subscription in Stripe, so Stripe stops billing it.
  const subscription = await stripe.subscriptions
    .retrieve(invoiceSubscriptionId)
    .catch((err): PlanSubscription => {
      if (isResourceMissing(err)) return { id: invoiceSubscriptionId };
      throw err;
    });
  const outcome = await endBasePlan({
    userId: user.id,
    subscription,
    cause: "refund",
  });
  if (outcome && !outcome.applied) {
    console.log(
      "[stripe-webhook] charge.refunded leaves the account alone — the refund is not for the plan it holds",
      {
        eventId: event.id,
        chargeId: refundedCharge.id,
        invoiceSubscriptionId,
        currentSubscriptionId: outcome.currentSubscriptionId,
        reason: outcome.reason,
      },
    );
  }
}

/**
 * RA-6965 — resolves the invoice id backing a PaymentIntent via the 2026-05-27
 * Invoice Payments API (Charge.invoice / PaymentIntent.invoice were removed).
 * Returns null when the PaymentIntent has no invoice payment (e.g. a bare
 * addon / lifetime one-time charge).
 */
async function resolveInvoiceIdForPaymentIntent(
  paymentIntentId: string,
): Promise<string | null> {
  const payments = await stripe.invoicePayments.list({
    payment: { type: "payment_intent", payment_intent: paymentIntentId },
    limit: 1,
  });
  const invoiceRef = payments.data[0]?.invoice;
  if (!invoiceRef) return null;
  return typeof invoiceRef === "string" ? invoiceRef : invoiceRef.id;
}
