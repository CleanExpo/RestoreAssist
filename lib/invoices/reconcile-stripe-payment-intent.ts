/**
 * Stripe payment_intent.succeeded -> RestoreAssist invoice reconciliation.
 *
 * Moved unchanged out of app/api/webhooks/stripe/route.ts (RA-1139 and the
 * serializable-transaction hardening) so the platform webhook and the P1-MNY-01
 * Connect webhook share ONE copy of the money path.
 *
 * P1-MNY-01 adds one rule, applied only when `connectedAccountId` is given (the
 * Connect webhook passes `event.account`): the invoice is paid only if the
 * money landed in the connected account of the invoice's OWN business (its
 * workspace, or for an unlinked invoice, see invoice-business.ts). Any other
 * account — or an invoice whose business is unproven or not connected —
 * leaves the invoice unpaid and writes a `stripe_connect_account_mismatch`
 * audit row on it, committed in the same transaction.
 *
 * The caller maps the result to HTTP. Exceptions (metadata, currency or amount
 * mismatches, conflicting evidence) are thrown, exactly as before, so the
 * webhook records the event FAILED and Stripe retries.
 *
 * Money that arrives and is not recorded on its invoice is also raised with the
 * business, once (raiseUnrecordedPayment). Stripe stops retrying after a few
 * days, and by itself a FAILED row is seen by nobody in the business.
 */
import type Stripe from "stripe";
import { unlinkedInvoiceOwnsAccount } from "@/lib/invoices/invoice-business";
import { prisma } from "@/lib/prisma";
import { balanceAddsUp, isChargeable } from "@/lib/invoices/chargeable";
import { withAppliedCredit } from "@/lib/invoices/credit-evidence";
import { closeStaleCheckouts } from "@/lib/invoices/checkout-session";
import { raiseUnrecordedPayment } from "@/lib/invoices/payment-alerts";
import { onInvoicePaid } from "@/lib/lifecycle/subscribers/invoice-paid";

export type InvoicePaymentIntentResult =
  /** Not an invoice payment (one-time add-on / lifetime) — fulfilled elsewhere. */
  | { kind: "not-invoice" }
  /**
   * Carries none of RESTOREASSIST_PAYMENT_INTENT_KEYS, e.g. the PaymentIntent
   * Stripe creates for a subscription invoice (RA-8950). Not a RestoreAssist
   * invoice payment; each caller decides.
   */
  | { kind: "no-restoreassist-metadata" }
  /** Carries RestoreAssist metadata but no invoiceId (not an add-on/lifetime). */
  | { kind: "missing-invoice-id" }
  | { kind: "orphan"; invoiceId: string }
  | { kind: "account-mismatch"; invoiceId: string }
  | { kind: "recorded"; invoiceId: string }
  | { kind: "already-recorded"; invoiceId: string };

/**
 * Every metadata key RestoreAssist writes on a PaymentIntent it creates
 * (payment_intent_data.metadata in app/api/invoices/[id]/checkout,
 * app/api/addons/checkout, app/api/checkout-lifetime and
 * app/api/revenue/job-file-audit/checkout). A PaymentIntent carrying none of
 * them was not created by the app.
 */
const RESTOREASSIST_PAYMENT_INTENT_KEYS = [
  "type",
  "invoiceId",
  "invoiceNumber",
  "userId",
  "workspaceId",
  "addonKey",
  "addonReports",
] as const;

/** The payment is real and new, but its invoice cannot take it. */
class UnrecordablePaymentError extends Error {}

export interface ReconcileOptions {
  /**
   * The connected account the event came from (`event.account`). Given only by
   * the Connect webhook; when set, it must equal the invoice workspace's
   * `stripeConnectAccountId`.
   */
  connectedAccountId?: string | null;
}

export async function reconcileInvoicePaymentIntent(
  event: Stripe.Event,
  paymentIntent: Stripe.PaymentIntent,
  options: ReconcileOptions = {},
): Promise<InvoicePaymentIntentResult> {
  const invoiceId = paymentIntent.metadata?.invoiceId;
  const isConnect = options.connectedAccountId !== undefined;

  // R6 — one-time addon/lifetime payment intents legitimately carry NO
  // invoiceId (they are fulfilled via checkout.session.completed). Return
  // 2xx for them instead of 400, so Stripe does not enter a retry loop on
  // a payment that is not a RestoreAssist-invoice payment.
  if (!invoiceId) {
    const piType = paymentIntent.metadata?.type;
    const piUserId = paymentIntent.metadata?.userId;
    if (piType === "addon" || piType === "lifetime" || piUserId) {
      // Fulfilled elsewhere (the checkout.session.completed handler).
      return { kind: "not-invoice" };
    }
    // RA-8950 — a PaymentIntent with no RestoreAssist metadata at all is not
    // ours to reconcile: Stripe creates one, metadata empty, for every
    // subscription invoice, so a new subscriber's first payment landed here
    // and got a 400. "None at all" is checked against every key the app sets
    // on a PaymentIntent, so a damaged invoice PaymentIntent that kept any
    // of them (invoiceNumber, workspaceId, a type) still gets the 400 below.
    const metadata = paymentIntent.metadata ?? {};
    if (!RESTOREASSIST_PAYMENT_INTENT_KEYS.some((key) => metadata[key])) {
      return { kind: "no-restoreassist-metadata" };
    }
    // Genuine RestoreAssist-invoice PI that should have carried an
    // invoiceId → 400 so Stripe retries and ops are alerted.
    console.error(
      "[stripe-webhook] payment_intent.succeeded missing invoiceId metadata",
      {
        eventId: event.id,
        paymentIntentId: paymentIntent.id,
      },
    );
    return { kind: "missing-invoice-id" };
  }

  const amountReceived = paymentIntent.amount_received;
  const currency = paymentIntent.currency?.toUpperCase();
  const stripeChargeId =
    typeof paymentIntent.latest_charge === "string"
      ? paymentIntent.latest_charge
      : paymentIntent.latest_charge?.id;

  if (
    paymentIntent.status !== "succeeded" ||
    !Number.isInteger(amountReceived) ||
    amountReceived <= 0 ||
    !currency
  ) {
    throw new Error(
      `Invalid succeeded PaymentIntent payload for ${paymentIntent.id}`,
    );
  }

  // An invoice with no workspace: is this account its own business's? Asked
  // before the transaction, which must not wait on a second connection.
  let ownsUnlinked = false;
  if (options.connectedAccountId) {
    const origin = await prisma.invoice.findUnique({
      where: { id: invoiceId },
      select: { workspaceId: true, userId: true, createdAt: true },
    });
    if (origin && !origin.workspaceId) {
      ownsUnlinked = await unlinkedInvoiceOwnsAccount(origin, options.connectedAccountId);
    }
  }

  let paymentResult:
    | { kind: "recorded" }
    | { kind: "already-recorded" }
    | { kind: "orphan" }
    | { kind: "account-mismatch" }
    | undefined;

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      paymentResult = await prisma.$transaction(
        async (tx) => {
          const invoice = await tx.invoice.findUnique({
            where: { id: invoiceId },
            select: {
              id: true,
              invoiceNumber: true,
              userId: true,
              status: true,
              currency: true,
              totalIncGST: true,
              amountPaid: true,
              amountDue: true,
              workspaceId: true,
              workspace: { select: { stripeConnectAccountId: true } },
            },
          });

          if (!invoice) return { kind: "orphan" as const };

          // P1-MNY-01: a Connect payment pays only the invoice of the firm
          // whose own connected account received the money.
          if (isConnect) {
            const expectedAccount =
              invoice.workspace?.stripeConnectAccountId ?? null;
            const isOwnAccount = invoice.workspaceId
              ? expectedAccount === options.connectedAccountId
              : ownsUnlinked;
            if (!options.connectedAccountId || !isOwnAccount) {
              await tx.invoiceAuditLog.create({
                data: {
                  invoiceId,
                  userId: invoice.userId,
                  action: "stripe_connect_account_mismatch",
                  description:
                    "A Stripe payment from a connected account that does not belong to this invoice's business was refused. The invoice was not marked paid.",
                  metadata: {
                    paymentIntentId: paymentIntent.id,
                    webhookEventId: event.id,
                    eventAccount: options.connectedAccountId ?? null,
                    expectedAccount,
                    workspaceId: invoice.workspaceId,
                    amount: amountReceived,
                    currency,
                  },
                },
              });
              return { kind: "account-mismatch" as const };
            }
          }

          if (
            paymentIntent.metadata?.type !== "invoice" ||
            paymentIntent.metadata?.userId !== invoice.userId ||
            paymentIntent.metadata?.invoiceNumber !== invoice.invoiceNumber
          ) {
            throw new UnrecordablePaymentError(
              `PaymentIntent ${paymentIntent.id} metadata does not match invoice ${invoiceId}`,
            );
          }

          if (currency !== invoice.currency.toUpperCase()) {
            throw new UnrecordablePaymentError(
              `PaymentIntent ${paymentIntent.id} currency does not match invoice ${invoiceId}`,
            );
          }

          const existingPayment = await tx.invoicePayment.findUnique({
            where: { stripePaymentIntentId: paymentIntent.id },
            select: {
              id: true,
              invoiceId: true,
              amount: true,
              currency: true,
              stripeChargeId: true,
              reconciled: true,
            },
          });

          if (existingPayment) {
            if (
              existingPayment.invoiceId !== invoiceId ||
              existingPayment.amount !== amountReceived ||
              existingPayment.currency.toUpperCase() !== currency ||
              (existingPayment.stripeChargeId &&
                stripeChargeId &&
                existingPayment.stripeChargeId !== stripeChargeId) ||
              !existingPayment.reconciled
            ) {
              throw new Error(
                `PaymentIntent ${paymentIntent.id} conflicts with existing payment evidence`,
              );
            }
            if (
              invoice.status !== "PAID" ||
              invoice.amountDue !== 0 ||
              !balanceAddsUp(await withAppliedCredit(tx, invoice))
            ) {
              throw new Error(
                `PaymentIntent ${paymentIntent.id} evidence conflicts with invoice balance`,
              );
            }

            const existingAllocation =
              await tx.invoicePaymentAllocation.findUnique({
                where: {
                  paymentId_invoiceId: {
                    paymentId: existingPayment.id,
                    invoiceId,
                  },
                },
                select: { allocatedAmount: true },
              });
            if (
              existingAllocation &&
              existingAllocation.allocatedAmount !== amountReceived
            ) {
              throw new Error(
                `PaymentIntent ${paymentIntent.id} conflicts with its invoice allocation`,
              );
            }
            if (!existingAllocation) {
              await tx.invoicePaymentAllocation.create({
                data: {
                  paymentId: existingPayment.id,
                  invoiceId,
                  allocatedAmount: amountReceived,
                },
              });
            }
            return { kind: "already-recorded" as const };
          }

          // The checkouts ask the same question before they charge, so a
          // payment they take can always be recorded here.
          if (!isChargeable(await withAppliedCredit(tx, invoice)) || amountReceived !== invoice.amountDue) {
            throw new UnrecordablePaymentError(
              `PaymentIntent ${paymentIntent.id} amount or invoice state does not match invoice ${invoiceId}`,
            );
          }

          const now = new Date();
          // When Stripe says it was paid: the payment was begun earlier, and
          // this may be a later try at recording it.
          const paidAt = event.created ? new Date(event.created * 1000) : now;
          const invoiceUpdated = await tx.invoice.updateMany({
            where: {
              id: invoiceId,
              amountPaid: invoice.amountPaid,
              amountDue: invoice.amountDue,
            },
            data: {
              // Not the total: a credit can have taken part of it, and is not money.
              amountPaid: invoice.amountPaid + amountReceived,
              amountDue: 0,
              status: "PAID",
              paidDate: paidAt,
            },
          });
          if (invoiceUpdated.count === 0) {
            throw Object.assign(
              new Error("Invoice changed during Stripe reconciliation"),
              { code: "P2034" },
            );
          }

          const payment = await tx.invoicePayment.create({
            data: {
              amount: amountReceived,
              currency: invoice.currency,
              paymentMethod: "STRIPE",
              paymentDate: paidAt,
              reference: paymentIntent.id,
              notes: isConnect
                ? "Automatically reconciled from Stripe Connect webhook"
                : "Automatically reconciled from Stripe webhook",
              stripePaymentIntentId: paymentIntent.id,
              stripeChargeId: stripeChargeId ?? null,
              webhookEventId: event.id,
              invoiceId,
              userId: invoice.userId,
              reconciled: true,
              reconciledAt: now,
            },
            select: { id: true },
          });

          await tx.invoicePaymentAllocation.create({
            data: {
              paymentId: payment.id,
              invoiceId,
              allocatedAmount: amountReceived,
            },
          });

          await tx.invoiceAuditLog.create({
            data: {
              invoiceId,
              userId: invoice.userId,
              action: "payment_received",
              description: `Stripe payment ${(amountReceived / 100).toFixed(2)} ${currency} reconciled`,
              metadata: {
                paymentId: payment.id,
                paymentIntentId: paymentIntent.id,
                stripeChargeId: stripeChargeId ?? null,
                webhookEventId: event.id,
                amount: amountReceived,
                currency,
                ...(isConnect
                  ? { connectedAccountId: options.connectedAccountId }
                  : {}),
              },
            },
          });

          return { kind: "recorded" as const };
        },
        { isolationLevel: "Serializable" },
      );
      break;
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === "P2034" && attempt < 3) continue;
      if (error instanceof UnrecordablePaymentError) {
        // Already reported if it fails. The refusal below is the reason to
        // keep, and it makes Stripe send the payment again either way.
        await raiseUnrecordedPayment(paymentIntent, options.connectedAccountId).catch(() => {});
      }
      throw error;
    }
  }

  if (paymentResult?.kind === "orphan") {
    console.error("[stripe-webhook] orphaned invoiceId — Invoice row not found", {
      eventId: event.id,
      invoiceId,
      paymentIntentId: paymentIntent.id,
    });
    // First: if the business cannot be told, this throws and Stripe retries.
    await raiseUnrecordedPayment(paymentIntent, options.connectedAccountId);
    await prisma.stripeWebhookEvent.updateMany({
      where: { stripeEventId: event.id },
      data: {
        status: "SKIPPED",
        processedAt: new Date(),
        errorMessage: `Invoice ${invoiceId} was not found`,
      },
    });
    return { kind: "orphan", invoiceId };
  }

  if (paymentResult?.kind === "account-mismatch") {
    console.error(
      "[stripe-connect-webhook] payment from a connected account that does not own the invoice — refused",
      {
        eventId: event.id,
        invoiceId,
        paymentIntentId: paymentIntent.id,
        eventAccount: options.connectedAccountId ?? null,
      },
    );
    await raiseUnrecordedPayment(paymentIntent, options.connectedAccountId);
    return { kind: "account-mismatch", invoiceId };
  }

  if (!paymentResult) {
    throw new Error(
      `Stripe reconciliation did not complete for ${paymentIntent.id}`,
    );
  }

  // Also when it was already recorded: the delivery that recorded it may have
  // stopped before it got here.
  await closeStaleCheckouts(invoiceId);

  // Punch-list P1 #21 — fire-and-forget invoice-paid subscriber.
  // Notifies the tradie + writes AuditLog. Deliberately does NOT
  // advance Inspection.status (SP-A §5.3 editability invariant —
  // only the human presses "Close Job"). Per CLAUDE.md rule #13,
  // the subscriber is fire-and-forget so its failure cannot block
  // the webhook's 200 to Stripe. The subscriber catches internally
  // and returns a result; .catch here is a defense-in-depth net.
  if (paymentResult.kind === "recorded") {
    void onInvoicePaid(invoiceId).catch((err) => {
      console.error(
        "[stripe-webhook] onInvoicePaid subscriber threw (non-fatal):",
        err instanceof Error ? err.message : err,
      );
    });
  }

  return { kind: paymentResult.kind, invoiceId };
}
