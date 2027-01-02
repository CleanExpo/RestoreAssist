import { NextRequest, NextResponse } from "next/server";
import { stripe } from "@/lib/stripe";
import { prisma } from "@/lib/prisma";
import { headers } from "next/headers";
import Stripe from "stripe";
import { Prisma, SubscriptionStatus } from "@prisma/client";
import { warnIfZeroRows } from "@/lib/prisma-assert";
import { raiseUnrecordedPayment } from "@/lib/invoices/payment-alerts";
import { reconcileInvoicePaymentIntent } from "@/lib/invoices/reconcile-stripe-payment-intent";
import { isInvoiceOnlinePaymentEnabled } from "@/lib/invoices/online-payment";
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
  isAddonSubscription,
  isProvenHolder,
  planItem,
  planNameFromStripe,
  type HeldSubscription,
  ownerAllows,
} from "@/lib/billing/live-base-subscription";
import {
  AccountChanged,
  PLAN_BEFORE,
  billingPeriod,
  endedOn,
  planAsItWas,
  untilAccountHolds,
  type PlanBefore,
} from "@/lib/billing/billing-period";
import { readSubscription } from "@/lib/billing/customer-subscriptions";
import { hasLifetime } from "@/lib/billing/lifetime";
import { allowanceFor } from "@/lib/billing/monthly-reset";
import { queueReceipt, sendReceipt } from "@/lib/billing/subscription-receipt";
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
          stripeCustomerId: idOf(subscription.customer),
          ...(owner ? { id: owner } : {}),
        };
        await untilAccountHolds(async () => {
          const reading = await readAccountThenStripe(subscription.id, () =>
            prisma.user.findFirst({ where: customer, select: ACCOUNT_FIELDS }),
          );
          if (reading && followsNoPlan(reading)) return;
          if (reading?.status !== "ACTIVE") {
            if (!reading) {
              // RA-1306: loud log when the event names an unknown customer.
              warnIfZeroRows({ count: 0 }, "stripe.subscription.created", {
                customerId: subscription.customer,
                subscriptionId: subscription.id,
              });
            }
            await handleSubscriptionUpdated(event, reprocessing);
            return;
          }
          // A late created for an older subscription never takes the account
          // from a newer one it holds (the one owner decides).
          const decision = await maySubscriptionTakeAccount(
            reading.account,
            reading.subscription,
            true,
            readSubscription,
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
            return;
          }
          await writeCurrentStatus(
            event,
            reading,
            customer,
            {
              subscriptionId: subscription.id,
              ...planFields(reading.subscription, reading.account.subscriptionId),
              ...allowanceFor(subscription.id, reading.account.subscriptionId),
              creditsRemaining: 999999,
            },
            decision.held,
          );
        });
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

        // The renewal is what the subscription says now, never this invoice's own
        // period: it may be an old one, delivered late. When Stripe can't be
        // asked, the delivery fails and Stripe sends it again.
        if (invoiceSubscriptionId) {
          await untilAccountHolds(async () => {
            const reading = await readAccountThenStripe(invoiceSubscriptionId, () =>
              prisma.user.findFirst({
                where: { subscriptionId: invoiceSubscriptionId },
                select: ACCOUNT_FIELDS,
              }),
            );
            // A subscription naming its owner renews only that user.
            if (!reading || !ownerAllows(reading.subscription, reading.account.id)) return;
            if (followsNoPlan(reading)) return;
            // The status too: an account that was behind has just caught up.
            await writeCurrentStatus(
              event,
              reading,
              { id: reading.account.id },
              {
                ...planFields(reading.subscription, invoiceSubscriptionId),
                creditsRemaining: reading.status === "ACTIVE" ? 999999 : undefined,
              },
            );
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
          const isTheirPlan = await untilAccountHolds(async () => {
            const reading = await readAccountThenStripe(failedSubscriptionId, () =>
              prisma.user.findFirst({
                where: { subscriptionId: failedSubscriptionId },
                select: ACCOUNT_FIELDS,
              }),
            );
            if (!reading || followsNoPlan(reading)) return false;
            // A failed payment never reopens a cancelled account.
            if (reading.status && reading.account.subscriptionStatus !== "CANCELED") {
              await writeCurrentStatus(
                event,
                reading,
                { subscriptionId: failedSubscriptionId },
                planFields(reading.subscription, failedSubscriptionId),
              );
            }
            return true;
          });
          // An add-on that failed is not the plan, whatever its invoice says.
          if (isTheirPlan) await tellHolderPaymentFailed(failedInvoice, failedSubscriptionId);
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
const ACCOUNT_FIELDS = { id: true, lifetimeAccess: true, subscriptionPlan: true, ...PLAN_BEFORE } as const;

type AccountBefore = PlanBefore & {
  id: string;
  lifetimeAccess: boolean | null;
  subscriptionPlan: string | null;
  subscriptionStatus: SubscriptionStatus | null;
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
  const subscription = await readSubscription(subscriptionId);
  const mapped = subscriptionStatusFromStripe(subscription);
  // A subscription naming another owner, or with no plan in it, never activates
  // this account; a downgrade still applies.
  const status =
    mapped === "ACTIVE" && (!ownerAllows(subscription, account.id) || !planItem(subscription))
      ? null
      : mapped;
  return { account, subscription, status };
}

/**
 * What was read changes nothing about the account's plan: the subscription is an
 * add-on, whatever it is recorded as, or the account was bought for life.
 */
const followsNoPlan = ({ account, subscription }: { account: AccountBefore; subscription: Stripe.Subscription }) =>
  hasLifetime(account) || isAddonSubscription(subscription);

/** What the subscription says of the plan: what it is called, and its dates. */
const planFields = (subscription: Stripe.Subscription, heldSubscriptionId: string | null) => ({
  subscriptionPlan: planNameFromStripe(subscription) ?? undefined,
  ...billingPeriod(subscription, heldSubscriptionId),
});

/** Stripe gives a reference as an id, or as the whole object where it is expanded. */
const idOf = (reference: string | { id: string } | null | undefined) =>
  typeof reference === "string" ? reference : (reference?.id ?? null);

/** When Stripe made an event. */
const madeAt = (event: Stripe.Event) => (event.created ? new Date(event.created * 1000) : null);

/**
 * Writes the status just read from Stripe, only while the account is still as
 * it was before that read. Otherwise it throws AccountChanged, to be decided
 * afresh by untilAccountHolds. Its entry in the history is kept in the same
 * commit.
 */
async function writeCurrentStatus(
  event: Stripe.Event,
  reading: {
    account: AccountBefore;
    subscription: Stripe.Subscription;
    status: StripeDerivedStatus | null;
  },
  where: Prisma.UserWhereInput,
  data: Omit<Prisma.UserUpdateManyMutationInput, "subscriptionStatus"> & {
    subscriptionId?: string;
  },
  /** The subscription this one takes the account from. */
  replaced?: Stripe.Subscription,
  /** The caller's transaction, and what else its entry keeps. */
  within?: { tx: Prisma.TransactionClient; details: Record<string, string | null> },
): Promise<void> {
  const { account, subscription, status } = reading;
  const write = async (tx: Prisma.TransactionClient) => {
    const { count } = await tx.user.updateMany({
      where: { ...where, AND: [planAsItWas(account)] },
      data: { ...data, subscriptionStatus: status ?? undefined },
    });
    if (count === 0) throw new AccountChanged(account.id);
    const to = status ?? account.subscriptionStatus;
    const sameSubscription = account.subscriptionId === subscription.id;
    // A renewal that only moves the dates is no change to keep.
    if (to === account.subscriptionStatus && sameSubscription && !within) return;
    await recordChange(tx, {
      userId: account.id,
      from: account.subscriptionStatus,
      to,
      subscription,
      sameSubscription,
      replaced,
      stripeEventId: event.id,
      eventAt: madeAt(event),
      details: within?.details,
    });
  };
  await (within ? write(within.tx) : prisma.$transaction(write));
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
  const customerId = idOf(session.customer);
  const subscriptionId = idOf(session.subscription);

  if (!metadataUserId) {
    console.error(
      "[stripe-webhook] checkout.session.completed missing metadata.userId",
      event.id,
    );
    return;
  }
  // Stripe makes the subscription before it completes the checkout. Without one
  // there is no plan to put on the account, and nothing of it may change.
  if (!subscriptionId) {
    reportError(new Error("A completed plan checkout names no subscription: nothing was changed"), {
      stage: "stripe-webhook:checkout",
      userId: metadataUserId,
      sessionId: session.id,
    });
    return;
  }

  const receipt = await untilAccountHolds(() =>
    applyPlanCheckout(event, session, { metadataUserId, tier, customerId, subscriptionId }, reprocessing),
  );
  // RA-1261: the branded activation receipt. It is owed from the commit that
  // activated the plan, so the retry job sends it if this send never happens.
  if (receipt) await sendReceipt(session, receipt.subscription, metadataUserId);
}

/**
 * Applies a paid plan checkout to the account. Returns the subscription when
 * this delivery began the plan, so its receipt is owed.
 */
async function applyPlanCheckout(
  event: Stripe.Event,
  session: Stripe.Checkout.Session,
  {
    metadataUserId,
    tier,
    customerId,
    subscriptionId,
  }: {
    metadataUserId: string;
    tier: string | null;
    customerId: string | null;
    subscriptionId: string;
  },
  reprocessing: boolean,
): Promise<{ subscription: Stripe.Subscription } | null> {
  // RA-8431: read Stripe before anything is recorded, so a failed read leaves
  // nothing behind and the retry is a first delivery again.
  const reading = await readAccountThenStripe(subscriptionId, () =>
    prisma.user.findUnique({
      where: { id: metadataUserId },
      select: ACCOUNT_FIELDS,
    }),
  );
  if (!reading) {
    warnIfZeroRows({ count: 0 }, "stripe.checkout.completed.activate", {
      customerId,
      subscriptionId,
      userId: metadataUserId,
    });
    return null;
  }
  const { account, subscription, status } = reading;
  // The session names this user; a subscription naming another user is never
  // recorded against them.
  if (!ownerAllows(subscription, metadataUserId)) {
    console.error(
      "[stripe-webhook] checkout.session.completed subscription names another user",
      event.id,
    );
    return null;
  }
  // The checkout page can have left its mark off; what was bought has not. An
  // add-on goes to its own entitlement, and never begins the plan.
  if (isAddonSubscription(subscription)) {
    if (!(await applyRecurringAddonSubscription(subscription))) {
      console.error(
        "[stripe-webhook] checkout.session.completed is for an add-on that doesn't say which",
        event.id,
      );
    }
    return null;
  }
  // Lifetime access is never traded for a plan that is paid by the month. They
  // have paid for both, which a person has to put right.
  if (hasLifetime(account)) {
    reportError(
      new Error("A plan was bought for an account that has lifetime access: check whether to cancel and refund it"),
      { stage: "stripe-webhook:checkout", userId: metadataUserId, subscriptionId },
    );
    return null;
  }
  const live = status === "ACTIVE";
  if (!planItem(subscription)) {
    reportError(new Error("A paid checkout has no plan on it: nothing was activated"), {
      stage: "stripe-webhook:checkout",
      userId: metadataUserId,
      subscriptionId,
    });
    return null;
  }
  // RA-8707 / RA-8431: whether this subscription may replace the one the
  // account holds is decided by the one owner, before anything is recorded. A
  // retried old session never takes the account from a newer running plan.
  const decision = await maySubscriptionTakeAccount(account, subscription, live, readSubscription);
  const keepsHeld = !decision.take;
  const replaced = decision.take ? decision.held : undefined;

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

        await writeCurrentStatus(
          event,
          reading,
          { id: metadataUserId },
          {
            stripeCustomerId: customerId ?? undefined,
            subscriptionId,
            subscriptionPlan: planNameFromStripe(subscription) ?? tier ?? undefined,
            ...billingPeriod(subscription, account.subscriptionId),
            // Also while it is still behind on its first payment: once it
            // runs, nothing is left to say that it was a new one.
            ...allowanceFor(subscriptionId, account.subscriptionId),
            creditsRemaining: live ? 999999 : undefined,
          },
          replaced,
          { tx, details: { tier, sessionId: session.id } },
        );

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
          if (!dedupedReplay) await queueReceipt(session, metadataUserId, tx);
        }
      });
    } catch (error) {
      if (error === replay) return null;
      throw error;
    }
  }

  // A repeat of a checkout already recorded owes no second receipt, and one
  // that activated nothing owes none.
  return dedupedReplay || !live || keepsHeld ? null : { subscription };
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
  await untilAccountHolds(async () => {
    // RA-8431: the one owner (lib/billing/stripe-status.ts) decides; null = no change.
    const reading = await readAccountThenStripe(subscriptionId, () =>
      prisma.user.findFirst({
        where: { subscriptionId },
        select: ACCOUNT_FIELDS,
      }),
    );
    if (!reading?.status || followsNoPlan(reading)) return;
    const { account: user, subscription: sub, status: mapped } = reading;
    // Preserve RA-907/RA-893: refresh the billing dates if present. The plan can
    // have changed on the same subscription, from monthly to yearly.
    const fields = planFields(sub, subscriptionId);

    if (mapped === user.subscriptionStatus) {
      // trialing -> active is ACTIVE -> ACTIVE here, but the period end moves from the
      // trial end to the first paid period. Without it the integration gate
      // (subscriptionEndsAt < now) shuts the day a Founding Trial starts paying.
      // It is written when nothing moved too: `updatedAt` then tells a slower
      // delivery that what it read from Stripe is the older word.
      await writeIfStillHeld(prisma, {
        userId: user.id,
        heldSubscriptionId: subscriptionId,
        eventSubscriptionId: subscriptionId,
        before: user,
        data: { ...fields, updatedAt: new Date() },
      });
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
          before: user,
          data: { subscriptionStatus: mapped, ...fields },
        }),
    );
  });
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
        | "has-lifetime-access"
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
 * RA-8431: `before` is the account as it was when the change was decided; if
 * anything was written to it meanwhile, this throws AccountChanged so it is
 * decided afresh.
 */
async function writeIfStillHeld(
  db: UserDb,
  write: {
    userId: string;
    heldSubscriptionId: string | null;
    eventSubscriptionId: string;
    before: AccountBefore;
    data: Prisma.UserUpdateInput;
  },
): Promise<DowngradeOutcome> {
  const { userId, heldSubscriptionId, eventSubscriptionId, before, data } = write;
  try {
    await db.user.update({
      // `subscriptionId` is a unique column, so the unique-key slot cannot
      // take null; the AND filter can, and still makes the write conditional.
      where: {
        id: userId,
        AND: [{ subscriptionId: heldSubscriptionId }, planAsItWas(before)],
      },
      data,
    });
  } catch (err: unknown) {
    // P2025: no row matched, so the subscription id changed after the read.
    if (
      typeof err === "object" &&
      err !== null &&
      "code" in err &&
      (err as { code?: string }).code === "P2025"
    ) {
      const now = await db.user
        .findFirst({ where: { id: userId }, select: { subscriptionId: true } })
        .catch(() => null);
      if (!now || now.subscriptionId === heldSubscriptionId) {
        throw new AccountChanged(userId);
      }
      const currentSubscriptionId = now.subscriptionId;
      console.warn(
        "[stripe] change refused - the user's subscription changed during the write",
        { userId, eventSubscriptionId, currentSubscriptionId },
      );
      return {
        applied: false,
        reason: "changed-during-write",
        currentSubscriptionId,
      };
    }
    throw err;
  }
  return { applied: true, from: before.subscriptionStatus };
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
  | { holds: true; account: AccountBefore }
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
    return { holds: true, account: held };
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
 *
 * Lifetime access was bought on its own, so it outlives any plan. The end is the
 * day Stripe ended it, which a late delivery or the nightly check can be long
 * after; where Stripe doesn't say, it ends now.
 */
export async function downgradeUserToCanceled(
  userId: string,
  subscription: PlanSubscription,
  db: UserDb = prisma,
): Promise<DowngradeOutcome> {
  const eventSubscriptionId = subscription.id;
  const held = await holderOf(userId, subscription, db);
  if (!held.holds) return held.refusal;
  const { account } = held;
  if (hasLifetime(account)) {
    return { applied: false, reason: "has-lifetime-access", currentSubscriptionId: account.subscriptionId };
  }

  // One that has ended already keeps the day it did: a refund ends it, and
  // Stripe's own word of it follows.
  const { subscriptionStatus: status, subscriptionEndsAt: endsAt } = account;
  const now = new Date();
  const ended = status === "CANCELED" && endsAt && endsAt <= now ? endsAt : now;
  return writeIfStillHeld(db, {
    userId,
    heldSubscriptionId: account.subscriptionId,
    eventSubscriptionId,
    before: account,
    data: {
      subscriptionStatus: "CANCELED",
      subscriptionEndsAt: endedOn(subscription) ?? ended,
      nextBillingDate: null,
    },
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
  const outcome = await untilAccountHolds(() =>
    recordAndApply(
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
    ),
  );
  if (!outcome) return null;

  // RA-8711 (RA-8705 meets RA-8707): a refused downgrade means the account
  // does not hold this subscription now, so "your plan ended" would be false.
  if (outcome.applied) await tellHolderSubscriptionEnded(subscription, userId);
  else if (cause === "stripe-ended" && outcome.reason !== "has-lifetime-access") reportEndedNoticeWithheld(subscription, userId);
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
  const subscription = await readSubscription(invoiceSubscriptionId).catch((err): PlanSubscription => {
    if (isResourceMissing(err)) return { id: invoiceSubscriptionId };
    throw err;
  });
  if (isAddonSubscription(subscription)) {
    // Stripe goes on charging for it, so a person decides whether it ends too.
    reportError(new Error("An add-on was refunded in full and is still running: check whether to cancel it"), {
      stage: "stripe-webhook:refund",
      userId: user.id,
      subscriptionId: invoiceSubscriptionId,
    });
    return;
  }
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
