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
 *  - applyExternalBalance: the provider's record of the invoice (Xero).
 *
 * A credit note is not money. It can settle an invoice, but only on the
 * provider's own record (creditEvidence below), and is kept as an audit log
 * entry, never as an InvoicePayment row or in amountPaid.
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
import { CREDIT_APPLIED_ACTION, type CreditEvidence } from "@/lib/invoices/credit-evidence";
import { raiseAccountingPayment } from "@/lib/invoices/payment-alerts";
import { isOutstanding } from "@/lib/invoice-status";
import { prisma } from "@/lib/prisma";

interface ExternalInvoiceRef {
  invoiceId: string;
  /** Provider id, owner and workspace. Every read and write repeats it. */
  invoiceScope: Pick<
    Prisma.InvoiceWhereInput,
    "externalSyncProvider" | "userId" | "workspaceId"
  > & { externalInvoiceId?: string };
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
 * The check inside the transaction is the idempotency guard; the unique index
 * on provider and payment id (migration 20261012160000) backs it. It closes the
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

      // Paid in full on the day the last of the money came: this payment isn't
      // always the latest of them.
      const { _max } =
        updated.amountDue <= 0
          ? await tx.invoicePayment.aggregate({
              where: { invoiceId: input.invoiceId },
              _max: { paymentDate: true },
            })
          : { _max: null };

      // Clamp amountDue to 0 and set PAID if fully settled.
      await tx.invoice.update({
        where,
        data:
          updated.amountDue <= 0
            ? { amountDue: 0, status: InvoiceStatus.PAID, paidDate: _max?.paymentDate ?? payment.paymentDate }
            : { status: InvoiceStatus.PARTIALLY_PAID },
      });

      await auditPayment(tx, input, invoice.userId, payment, created.id);
      return created;
    });
  } finally {
    await closeStaleCheckouts(input.invoiceId);
  }
}

/** Credit the provider shows applied to this one invoice. */
export interface ExternalCredit {
  notes: { id: string; number: string | null; cents: number }[];
  /** Overpayments and prepayments: money taken earlier, not a credit note. */
  otherCents: number;
}

export interface ExternalBalance {
  /** Everything the provider says has been paid on the invoice, in cents. */
  totalPaidCents: number;
  /** What the provider says is still owed, in cents. */
  amountDueCents: number;
  /** When the money arrived. */
  paidAt: Date;
  /** When the invoice was settled, if the provider says. Else paidAt. */
  settledAt?: Date | null;
  currency?: string | null;
  /** Null when the provider does not say whether anything was credited. */
  credit: ExternalCredit | null;
  /** Every payment the provider lists on the invoice; null when not listed. */
  paymentIds: string[] | null;
  /** The payment that was reported. Absent when the provider only says "paid". */
  payment?: {
    externalPaymentId: string;
    amountCents: number;
    reference: string | null;
  };
}

/** "held": there is money a person has to look at. They have been told. */
export type ExternalBalanceOutcome = "settled" | "part-paid" | "unchanged" | "held";

/** More than any difference in rounding: a cent for each line. */
const ROUNDING_CENTS = 100;

/**
 * The provider's record does not list a payment we already hold from it: the
 * record was read before that payment, or the payment was removed since. The
 * caller reads it again once; a second time it is a removal, for a person.
 */
export class ExternalRecordBehindError extends Error {
  constructor(
    invoiceId: string,
    readonly payment: { id: string; amountCents: number },
  ) {
    super(`The accounting record of invoice ${invoiceId} lacks a payment already recorded here`);
    this.name = "ExternalRecordBehindError";
  }
}

const INVOICE_KEY = "invoice-paid:";
const SYSTEM_NAMES: Partial<Record<IntegrationProvider, string>> = {
  XERO: "Xero",
  QUICKBOOKS: "QuickBooks",
  MYOB: "MYOB",
};

/** Why a payment was not added. Nothing was written. */
interface Held {
  held: string;
}

/**
 * What credit has the provider applied, to store beside the new balance? Null
 * when none. To settle, throws, so nothing is written, when credit is needed to
 * reach the total and the provider's record does not prove it: payments plus
 * credit must equal the total exactly.
 */
function creditEvidence(
  input: ExternalInvoiceRef & { balance: ExternalBalance },
  invoice: { totalIncGST: number },
  paidCents: number,
  settled: boolean,
): CreditEvidence | null {
  const { credit } = input.balance;
  if (!credit) {
    if (!settled || paidCents >= invoice.totalIncGST) return null;
    throw new Error(
      `${input.provider} shows nothing owing on invoice ${input.invoiceId} but does not show what settled it`,
    );
  }
  const creditCents = credit.notes.reduce((sum, note) => sum + note.cents, 0);
  if (creditCents + credit.otherCents === 0) return null;
  if (settled && paidCents + creditCents + credit.otherCents !== invoice.totalIncGST) {
    throw new Error(
      `Payments plus credit in ${input.provider} do not equal the total of invoice ${input.invoiceId}`,
    );
  }
  if (settled && creditCents === 0) return null;
  return {
    provider: input.provider,
    externalInvoiceId: input.externalInvoiceId,
    creditNotes: credit.notes,
    creditCents,
    otherCents: credit.otherCents,
    paidCents,
    totalCents: invoice.totalIncGST,
  };
}

/**
 * Bring an invoice up to the provider's record of it, writing a payment row
 * for money not yet recorded here.
 *
 * A payment with its own id is never recorded for less than its amount. It is
 * new and gets its own row; or it was already entered here without an id, which
 * its reference shows, or that the two together are more than the invoice, and
 * that row takes the id. Anything less certain is held: nothing is written, and
 * the business is told. An equal amount alone is not proof, and neither is any
 * payment for an invoice that isn't being collected.
 *
 * Two figures are kept apart, both read under a row lock. The balance moves by
 * what `amountPaid` lacks; the row holds what the payment rows lack. They
 * differ when an older version counted money and wrote no row. Neither is ever
 * more than the provider holds, so every order of events is safe: a webhook
 * repeated, the backstop poll after a webhook, or a payment's own event after
 * the poll already recorded the total, all find nothing left to add.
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
    const result = await prisma.$transaction(async (tx): Promise<ExternalBalanceOutcome | Held> => {
      await tx.$queryRaw(
        Prisma.sql`SELECT "id" FROM "Invoice" WHERE "id" = ${invoiceId} FOR UPDATE`,
      );
      const invoice = await tx.invoice.findFirst({
        where,
        select: { status: true, amountPaid: true, totalIncGST: true, currency: true, userId: true },
      });
      if (!invoice) throw new Error(`Invoice ${invoiceId} is no longer in scope`);
      if (payment && (await findRecorded(tx, input, payment.externalPaymentId))) {
        return "unchanged";
      }

      // Amounts carry no currency of their own, so another currency's cents
      // must never be written as ours.
      if (balance.currency && balance.currency.toUpperCase() !== invoice.currency.toUpperCase()) {
        throw new Error(`${input.provider} holds invoice ${invoiceId} in another currency`);
      }

      const rows = await tx.invoicePayment.findMany({
        where: { invoiceId },
        select: { id: true, amount: true, reference: true, externalPaymentId: true, externalProvider: true },
        take: 1000,
      });
      const rowsCents = rows.reduce((sum, row) => sum + row.amount, 0);
      const collecting = isOutstanding(invoice.status);
      if (!collecting && invoice.status !== InvoiceStatus.PAID) {
        // Cancelled, written off, refunded or never sent: it stays so.
        return balance.totalPaidCents > rowsCents
          ? { held: `the invoice is ${invoice.status.replace(/_/g, " ").toLowerCase()}` }
          : "unchanged";
      }
      const listed = balance.paymentIds && new Set(balance.paymentIds);
      const missing =
        listed && collecting && balance.amountDueCents > 0
          ? rows.find(
              ({ externalPaymentId: id, externalProvider }) =>
                externalProvider === input.provider && id && !id.startsWith(INVOICE_KEY) && !listed.has(id),
            )
          : undefined;
      if (missing) {
        throw new ExternalRecordBehindError(invoiceId, {
          id: missing.externalPaymentId!,
          amountCents: missing.amount,
        });
      }

      const room = Math.max(0, balance.totalPaidCents - rowsCents);
      const byHand = rows.filter((row) => !row.externalPaymentId);
      const equal = payment ? byHand.filter((row) => row.amount === payment.amountCents) : [];
      const plain = (reference: string | null | undefined) => reference?.trim().toLowerCase() || null;
      const named = equal.filter(
        (row) => plain(row.reference) !== null && plain(row.reference) === plain(payment?.reference),
      );
      // If none of what was typed here is also there, the customer has paid
      // more than the invoice. So the one equal entry is this payment.
      const mustOverlap =
        byHand.reduce((sum, row) => sum + row.amount, 0) + balance.totalPaidCents >
        invoice.totalIncGST + ROUNDING_CENTS;
      const sameEntry =
        named.length > 0 ? named[0] : equal.length === 1 && mustOverlap ? equal[0] : undefined;
      if (payment && !sameEntry && equal.length > 0) {
        return { held: "one of the same amount is already recorded here, and it may be the same one" };
      }
      if (payment && sameEntry) {
        await tx.invoicePayment.update({
          where: { id: sameEntry.id },
          data: {
            externalPaymentId: payment.externalPaymentId,
            externalProvider: input.provider,
            reconciled: true,
            reconciledAt: new Date(),
          },
        });
      } else if (payment && payment.amountCents > room) {
        // On a paid invoice the poll counted it with the rest.
        if (!collecting && room === 0) return "unchanged";
        return { held: "it doesn't fit with the payments recorded here" };
      }
      if (!collecting) {
        if (sameEntry || room === 0) return "unchanged";
        return { held: "the invoice is already paid" };
      }
      const rowCents = sameEntry ? 0 : (payment?.amountCents ?? room);
      const unrecorded = Math.max(0, balance.totalPaidCents - invoice.amountPaid);
      const credit = Math.min(payment ? rowCents : unrecorded, unrecorded);
      const amountPaid = invoice.amountPaid + credit;
      if (credit > 0 && amountPaid > invoice.totalIncGST + ROUNDING_CENTS) {
        return { held: "it is more than is owing here" };
      }
      let amountDue = balance.amountDueCents + (unrecorded - credit);
      // Nothing new in this payment, and more is still owed: leave the invoice alone.
      if (credit === 0 && rowCents === 0 && amountDue > 0) return "unchanged";
      const settled = amountDue === 0;
      const evidence = creditEvidence(input, invoice, amountPaid, settled);
      if (!settled) {
        // The provider can round a total a cent from ours. Ours must still add up.
        const credited = (evidence?.creditCents ?? 0) + (evidence?.otherCents ?? 0);
        const owing = invoice.totalIncGST - amountPaid - credited;
        if (owing > 0 && Math.abs(owing - amountDue) === 1) amountDue = owing;
      }

      await tx.invoice.update({
        where,
        data: {
          amountPaid,
          amountDue,
          ...(settled
            ? { status: InvoiceStatus.PAID, paidDate: balance.settledAt ?? balance.paidAt }
            : { status: InvoiceStatus.PARTIALLY_PAID }),
        },
      });

      // No row for $0: an invoice cleared only by a credit note had no payment.
      if (rowCents > 0) {
        const row: PaymentRow = {
          // With no payment id, the row is keyed by the provider's invoice id.
          externalPaymentId:
            payment?.externalPaymentId ?? `${INVOICE_KEY}${input.externalInvoiceId}`,
          amountCents: rowCents,
          paymentDate: balance.paidAt,
          reference: payment?.reference ?? null,
          notes: payment
            ? `Automatically recorded from ${input.provider}`
            : `Automatically recorded: ${input.provider} reported the invoice as paid`,
        };
        const created = await createPaymentRow(tx, input, invoice, row);
        await auditPayment(tx, input, invoice.userId, row, created.id);
      }
      if (evidence) {
        await tx.invoiceAuditLog.create({
          data: {
            invoiceId,
            userId: invoice.userId,
            action: CREDIT_APPLIED_ACTION,
            description: `Credit applied in ${input.provider}: $${((evidence.creditCents + evidence.otherCents) / 100).toFixed(2)} (not recorded as a payment)`,
            metadata: { ...evidence, ...(input.webhookEventId ? { webhookEventId: input.webhookEventId } : {}) },
          },
        });
      }
      return settled ? "settled" : "part-paid";
    });
    if (typeof result === "string") return result;
    await raiseAccountingPayment(invoiceId, {
      system: SYSTEM_NAMES[input.provider] ?? input.provider,
      key: payment?.externalPaymentId ?? `${INVOICE_KEY}${input.externalInvoiceId}`,
      amountCents: payment?.amountCents ?? balance.totalPaidCents,
      why: result.held,
    });
    return "held";
  } finally {
    await closeStaleCheckouts(input.invoiceId);
  }
}
