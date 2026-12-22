/**
 * RA-8807: the one owner of "money arrived in an accounting system, so move
 * the invoice here". Every path writes the InvoicePayment row and the balance
 * in the same transaction.
 *
 * Why: three Xero paths each set the invoice to PAID and wrote no
 * InvoicePayment row. The claim step "Record payment" needs that row
 * (recordPaymentGuard), so the claim could never close.
 *
 * Two ways in, because the providers tell us different things:
 *  - recordExternalInvoicePayment: one payment and its amount (QuickBooks, MYOB).
 *  - applyExternalBalance: the invoice's running totals (Xero).
 *
 * Both close any online payment page opened for the old balance, whatever the
 * outcome: "already recorded" can be the retry of a run that saved the money
 * and stopped before closing. Callers need not repeat it.
 *
 * lib/__tests__/xero-paid-one-owner-guard.test.ts refuses a Xero file that
 * sets an invoice to PAID by itself.
 */

import { InvoiceStatus, Prisma, type IntegrationProvider } from "@prisma/client";
import { closeStaleCheckouts } from "@/lib/invoices/checkout-session";
import { prisma } from "@/lib/prisma";

interface ExternalInvoiceRef {
  invoiceId: string;
  /** Provider id, owner and workspace. Every read and write repeats it. */
  invoiceScope: Pick<
    Prisma.InvoiceWhereInput,
    "externalSyncProvider" | "userId" | "workspaceId"
  > & { externalInvoiceId: string };
  provider: IntegrationProvider;
  externalInvoiceId: string;
  webhookEventId?: string;
}

interface PaymentRow {
  externalPaymentId: string;
  amountCents: number;
  paymentDate: Date;
  reference: string | null;
  notes: string;
}

/** The payment row. Callers hold the transaction that also moves the balance. */
function createPaymentRow(
  tx: Prisma.TransactionClient,
  ref: ExternalInvoiceRef,
  invoice: { userId: string; currency: string },
  row: PaymentRow,
) {
  return tx.invoicePayment.create({
    data: {
      amount: row.amountCents,
      currency: invoice.currency,
      paymentMethod: "EXTERNAL",
      paymentDate: row.paymentDate,
      reference: row.reference || `Payment from ${ref.provider}`,
      notes: row.notes,
      externalPaymentId: row.externalPaymentId,
      externalProvider: ref.provider,
      webhookEventId: ref.webhookEventId,
      invoiceId: ref.invoiceId,
      userId: invoice.userId,
      reconciled: true,
      reconciledAt: new Date(),
    },
    select: { id: true },
  });
}

async function auditPayment(
  tx: Prisma.TransactionClient,
  ref: ExternalInvoiceRef,
  userId: string,
  row: PaymentRow,
  paymentId: string,
) {
  await tx.invoiceAuditLog.create({
    data: {
      invoiceId: ref.invoiceId,
      userId,
      action: "payment_received",
      description: `Payment received from ${ref.provider}: $${(row.amountCents / 100).toFixed(2)}`,
      metadata: {
        provider: ref.provider,
        externalInvoiceId: ref.externalInvoiceId,
        externalPaymentId: row.externalPaymentId,
        paymentId,
        paymentAmount: row.amountCents,
        ...(ref.webhookEventId ? { webhookEventId: ref.webhookEventId } : {}),
      },
    },
  });
}

function findRecorded(
  tx: Prisma.TransactionClient,
  ref: ExternalInvoiceRef,
  externalPaymentId: string,
) {
  return tx.invoicePayment.findFirst({
    where: {
      externalPaymentId,
      invoiceId: ref.invoiceId,
      externalProvider: ref.provider,
    },
    select: { id: true },
  });
}

/**
 * Record one payment and credit its full amount. Returns null when this
 * payment is already recorded on this invoice.
 *
 * `externalPaymentId` has no DB unique constraint (only an index), so the
 * check inside the transaction is the idempotency guard. It closes the
 * multi-invoice partial-failure window: if a payment splits across invoices
 * and a later allocation throws after an earlier one committed, the event is
 * retried and re-runs every allocation (RA-6984).
 */
export async function recordExternalInvoicePayment(
  input: ExternalInvoiceRef & {
    payment: PaymentRow;
    invoice: { userId: string; currency: string };
  },
): Promise<{ id: string } | null> {
  const { payment, invoice } = input;
  const where = { ...input.invoiceScope, id: input.invoiceId };

  try {
    return await prisma.$transaction(async (tx) => {
      if (await findRecorded(tx, input, payment.externalPaymentId)) return null;

      const created = await createPaymentRow(tx, input, invoice, payment);

      // Atomic increment: avoids a stale read-modify-write across concurrent webhooks.
      const updated = await tx.invoice.update({
        where,
        data: {
          amountPaid: { increment: payment.amountCents },
          amountDue: { decrement: payment.amountCents },
        },
        select: { amountDue: true },
      });

      // Clamp amountDue to 0 and set PAID if fully settled.
      await tx.invoice.update({
        where,
        data:
          updated.amountDue <= 0
            ? { amountDue: 0, status: InvoiceStatus.PAID, paidDate: new Date() }
            : { status: InvoiceStatus.PARTIALLY_PAID },
      });

      await auditPayment(tx, input, invoice.userId, payment, created.id);
      return created;
    });
  } finally {
    await closeStaleCheckouts(input.invoiceId);
  }
}

export interface ExternalBalance {
  /** Everything the provider says has been paid on the invoice, in cents. */
  totalPaidCents: number;
  /** What the provider says is still owed, in cents. */
  amountDueCents: number;
  /** When the money arrived. Also the paid date when this settles the invoice. */
  paidAt: Date;
  /** The payment that was reported. Absent when the provider only says "paid". */
  payment?: {
    externalPaymentId: string;
    amountCents: number;
    reference: string | null;
  };
}

export type ExternalBalanceOutcome = "settled" | "part-paid" | "unchanged";

/**
 * Bring an invoice up to the provider's running totals, writing a payment row
 * for money not yet recorded here.
 *
 * The amount credited is never more than `totalPaid - amountPaid`, read under
 * a row lock. That makes every order of events safe: a webhook repeated, the
 * backstop poll after a webhook, or a payment's own event after the poll
 * already recorded the total, all find nothing left to credit.
 *
 * If the provider holds a payment we have not recorded yet, its amount stays
 * owing here until that payment's event, or the poll, records it. So an
 * invoice becomes PAID only when the recorded money matches the provider's.
 */
export async function applyExternalBalance(
  input: ExternalInvoiceRef & { balance: ExternalBalance },
): Promise<ExternalBalanceOutcome> {
  const { balance, invoiceId } = input;
  const { payment } = balance;
  for (const cents of [
    balance.totalPaidCents,
    balance.amountDueCents,
    payment?.amountCents ?? 0,
  ]) {
    if (!Number.isSafeInteger(cents) || cents < 0) {
      throw new Error(
        `${input.provider} reported an invalid amount for invoice ${invoiceId}`,
      );
    }
  }
  const where = { ...input.invoiceScope, id: invoiceId };

  try {
    return await prisma.$transaction(async (tx): Promise<ExternalBalanceOutcome> => {
      await tx.$queryRaw(
        Prisma.sql`SELECT "id" FROM "Invoice" WHERE "id" = ${invoiceId} FOR UPDATE`,
      );
      const invoice = await tx.invoice.findFirst({
        where,
        select: { status: true, amountPaid: true, currency: true, userId: true },
      });
      if (!invoice) throw new Error(`Invoice ${invoiceId} is no longer in scope`);
      if (invoice.status === InvoiceStatus.PAID) return "unchanged";
      if (payment && (await findRecorded(tx, input, payment.externalPaymentId))) {
        return "unchanged";
      }

      const unrecorded = Math.max(0, balance.totalPaidCents - invoice.amountPaid);
      const credit = payment
        ? Math.min(payment.amountCents, unrecorded)
        : unrecorded;
      const amountDue = balance.amountDueCents + (unrecorded - credit);
      // Nothing new in this payment, and more is still owed: leave the invoice alone.
      if (credit === 0 && amountDue > 0) return "unchanged";
      const settled = amountDue === 0;

      await tx.invoice.update({
        where,
        data: {
          amountPaid: invoice.amountPaid + credit,
          amountDue,
          ...(settled
            ? { status: InvoiceStatus.PAID, paidDate: balance.paidAt }
            : { status: InvoiceStatus.PARTIALLY_PAID }),
        },
      });

      // No row for $0: an invoice cleared only by a credit note had no payment.
      if (credit > 0) {
        const row: PaymentRow = {
          // With no payment id, the row is keyed by the provider's invoice id.
          externalPaymentId:
            payment?.externalPaymentId ?? `invoice-paid:${input.externalInvoiceId}`,
          amountCents: credit,
          paymentDate: balance.paidAt,
          reference: payment?.reference ?? null,
          notes: payment
            ? `Automatically recorded from ${input.provider}`
            : `Automatically recorded: ${input.provider} reported the invoice as paid`,
        };
        const created = await createPaymentRow(tx, input, invoice, row);
        await auditPayment(tx, input, invoice.userId, row, created.id);
      }
      return settled ? "settled" : "part-paid";
    });
  } finally {
    await closeStaleCheckouts(input.invoiceId);
  }
}
