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
 * provider's own record, and is kept as an audit log entry, never as an
 * InvoicePayment row or in amountPaid.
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
import { appliedCreditCents, CREDIT_APPLIED_ACTION, type CreditEvidence } from "@/lib/invoices/credit-evidence";
import { raiseAccountingNotice, type AccountingNotice } from "@/lib/invoices/payment-alerts";
import { isOutstanding } from "@/lib/invoice-status";
import { prisma } from "@/lib/prisma";

const SYSTEM_NAMES: Partial<Record<IntegrationProvider, string>> = {
  XERO: "Xero",
  QUICKBOOKS: "QuickBooks",
  MYOB: "MYOB",
};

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
 * payment is already recorded on this invoice, or when the invoice can't take
 * it (it isn't being collected, or less is owing): then the business is told.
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
    const result = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw(
        Prisma.sql`SELECT "id" FROM "Invoice" WHERE "id" = ${input.invoiceId} FOR UPDATE`,
      );
      if (await findRecorded(tx, input, payment.externalPaymentId)) return null;
      const now = await tx.invoice.findFirst({ where, select: { status: true, amountDue: true } });
      if (!now) throw new Error(`Invoice ${input.invoiceId} is no longer in scope`);
      if (!isOutstanding(now.status)) {
        return { why: `the invoice is ${now.status.replace(/_/g, " ").toLowerCase()}` };
      }
      if (payment.amountCents > now.amountDue) return { why: "it is more than is owing here" };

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
    if (result && "why" in result) {
      await raiseAccountingNotice(input.invoiceId, {
        kind: "added",
        system: SYSTEM_NAMES[input.provider] ?? input.provider,
        key: payment.externalPaymentId,
        amountCents: payment.amountCents,
        why: result.why,
      });
      return null;
    }
    return result;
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

/** One payment the provider lists on the invoice. */
export interface ExternalPaymentThere {
  id: string;
  cents: number;
  date: Date | null;
  reference: string | null;
}

/** The provider's whole record of one invoice, as it is now. */
export interface ExternalBalance {
  totalCents: number;
  totalPaidCents: number;
  amountDueCents: number;
  currency: string | null;
  /** When the invoice was settled, if the provider says. */
  settledAt: Date | null;
  credit: ExternalCredit;
  payments: ExternalPaymentThere[];
}

/** "held": there is something a person has to look at. They have been told. */
export type ExternalBalanceOutcome = "settled" | "part-paid" | "unchanged" | "held";

/**
 * The provider's record does not list a payment we already hold from it: the
 * record was read before that payment, or the payment was removed since. The
 * caller reads it again once; a second time (`final`) it is a removal.
 */
export class ExternalRecordBehindError extends Error {
  constructor(invoiceId: string) {
    super(`The accounting record of invoice ${invoiceId} lacks a payment already recorded here`);
    this.name = "ExternalRecordBehindError";
  }
}

/**
 * It was voided or deleted there. Nobody paid it, so nothing changes here, but
 * the business is told once when it still counts here: owing, or paid.
 */
export async function reportVoided(input: ExternalInvoiceRef): Promise<ExternalBalanceOutcome> {
  const invoice = await prisma.invoice.findFirst({
    where: { ...input.invoiceScope, id: input.invoiceId },
    select: { status: true },
  });
  if (!invoice) throw new Error(`Invoice ${input.invoiceId} is no longer in scope`);
  const owing = isOutstanding(invoice.status);
  if (!owing && invoice.status !== InvoiceStatus.PAID) return "unchanged";
  await raiseAccountingNotice(input.invoiceId, {
    kind: "differs",
    system: SYSTEM_NAMES[input.provider] ?? input.provider,
    key: `${key(input.externalInvoiceId)}:voided`,
    amountCents: 0,
    why: `it was voided there and is ${owing ? "still owing" : "paid"} here`,
  });
  return "held";
}

/** Rows an older version wrote for "paid", with no payment's own id. */
const INVOICE_KEY = "invoice-paid:";
const MAX_ROWS = 1000;

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const sum = (amounts: number[]) => amounts.reduce((total, cents) => total + cents, 0);
const plain = (reference: string | null | undefined) => reference?.trim().toLowerCase() || null;
// Provider ids can be GUIDs, which compare without case.
const key = (id: string) => id.toLowerCase();

interface Row {
  id: string;
  amount: number;
  reference: string | null;
  paymentMethod: string;
  externalPaymentId: string | null;
  externalProvider: string | null;
}

/** Typed in here by a person, so it may be one the provider has too. */
const typedIn = (row: Row) => !row.externalPaymentId && row.paymentMethod !== "STRIPE";

/**
 * The typed entries that are plainly one of the new payments: the same amount
 * and the same reference, and no second one like it on either side.
 */
function sameEntries(rows: Row[], fresh: ExternalPaymentThere[]) {
  const typed = rows.filter(typedIn);
  return fresh.flatMap((payment) => {
    const reference = plain(payment.reference);
    if (!reference) return [];
    const alike = typed.filter((row) => row.amount === payment.cents && plain(row.reference) === reference);
    const twins = fresh.filter((other) => other.cents === payment.cents && plain(other.reference) === reference);
    return alike.length === 1 && twins.length === 1 ? [{ row: alike[0], payment }] : [];
  });
}

/** Why the provider's record can't be used for this invoice, or null. */
function disagreement(
  balance: ExternalBalance,
  invoice: { totalIncGST: number; currency: string; lineItems: { gstRate: number | null }[] },
): string | null {
  const { totalCents, totalPaidCents, amountDueCents, credit } = balance;
  const creditCents = sum(credit.notes.map((note) => note.cents)) + credit.otherCents;
  if (balance.currency && balance.currency.toUpperCase() !== invoice.currency.toUpperCase()) {
    return `it is in ${balance.currency} there and ${invoice.currency} here`;
  }
  // It adds the tax up its own way: a cent for each line that has tax.
  const rounding = invoice.lineItems.filter((line) => line.gstRate !== 0).length;
  if (Math.abs(totalCents - invoice.totalIncGST) > rounding) {
    return `its total is ${dollars(totalCents)} there and ${dollars(invoice.totalIncGST)} here`;
  }
  if (
    totalPaidCents + creditCents + amountDueCents !== totalCents ||
    sum(balance.payments.map((payment) => payment.cents)) !== totalPaidCents
  ) {
    return "the amounts there don't add up";
  }
  return null;
}

/**
 * Bring an invoice up to the provider's record of it. The same whatever asks:
 * an event, a repeat of it, or the regular check.
 *
 * A new payment is added only when every payment recorded here came from the
 * provider, because then it can't be one of them. Each gets a row of its own.
 * A typed entry with the same amount and reference takes the payment's id
 * first. In any other case nothing is added and the business is told once:
 * about each payment, and about one that was removed or changed there. Only
 * an invoice that is being collected moves.
 *
 * The total there must be the total here, and its own amounts must add up. So
 * after a change the money paid here is exactly the money paid there.
 */
export async function applyExternalBalance(
  input: ExternalInvoiceRef & { balance: ExternalBalance; final?: boolean },
): Promise<ExternalBalanceOutcome> {
  const { balance, invoiceId, provider } = input;
  const { credit } = balance;
  for (const cents of [
    balance.totalCents,
    balance.totalPaidCents,
    balance.amountDueCents,
    credit.otherCents,
    ...credit.notes.map((note) => note.cents),
    ...balance.payments.map((payment) => payment.cents),
  ]) {
    if (!Number.isSafeInteger(cents) || cents < 0) {
      throw new Error(`${provider} reported an invalid amount for invoice ${invoiceId}`);
    }
  }
  const where = { ...input.invoiceScope, id: invoiceId };
  const creditCents = sum(credit.notes.map((note) => note.cents));
  const creditedCents = creditCents + credit.otherCents;
  const system = SYSTEM_NAMES[provider] ?? provider;
  /** About the invoice, not one payment. New figures there are a new notice. */
  const differs = (why: string): AccountingNotice => ({
    kind: "differs",
    system,
    key: [key(input.externalInvoiceId), balance.totalCents, balance.totalPaidCents, creditedCents, balance.amountDueCents].join(":"),
    amountCents: balance.totalPaidCents,
    why,
  });
  const notAdded = (payments: ExternalPaymentThere[], why: string): AccountingNotice[] =>
    payments.map((payment) => ({ kind: "added", system, key: payment.id, amountCents: payment.cents, why }));

  try {
    const result = await prisma.$transaction(
      async (tx): Promise<ExternalBalanceOutcome | AccountingNotice[]> => {
        await tx.$queryRaw(
          Prisma.sql`SELECT "id" FROM "Invoice" WHERE "id" = ${invoiceId} FOR UPDATE`,
        );
        const invoice = await tx.invoice.findFirst({
          where,
          select: {
            status: true, amountPaid: true, amountDue: true, totalIncGST: true, currency: true, userId: true,
            lineItems: { select: { gstRate: true }, take: MAX_ROWS },
          },
        });
        if (!invoice) throw new Error(`Invoice ${invoiceId} is no longer in scope`);
        const rows: Row[] = await tx.invoicePayment.findMany({
          where: { invoiceId },
          select: { id: true, amount: true, reference: true, paymentMethod: true, externalPaymentId: true, externalProvider: true },
          take: MAX_ROWS + 1,
        });
        if (rows.length > MAX_ROWS) throw new Error(`Invoice ${invoiceId} has too many payments to compare`);

        const nothingThere = balance.totalPaidCents + creditedCents === 0;
        const fromThere = rows.filter((row) => row.externalPaymentId && row.externalProvider === provider);
        const known = fromThere.filter((row) => !row.externalPaymentId!.startsWith(INVOICE_KEY));
        const summed = fromThere.filter((row) => row.externalPaymentId!.startsWith(INVOICE_KEY));

        const wrong = disagreement(balance, invoice);
        // Nothing has been paid there, so there is nothing to compare yet.
        if (wrong && nothingThere && fromThere.length === 0) return "unchanged";
        if (wrong) return [differs(wrong)];

        const there = new Map(balance.payments.map((payment) => [key(payment.id), payment]));
        const changes = known.flatMap((row): AccountingNotice[] => {
          const now = there.get(key(row.externalPaymentId!));
          if (now?.cents === row.amount) return [];
          const about = { kind: "changed", system, amountCents: row.amount } as const;
          return now
            ? [{ ...about, key: `${now.id}:${now.cents}`, why: `is now ${dollars(now.cents)}` }]
            : [{ ...about, key: row.externalPaymentId!, why: "was removed" }];
        });
        if (changes.length > 0 && !input.final) throw new ExternalRecordBehindError(invoiceId);

        const recorded = new Set(known.map((row) => key(row.externalPaymentId!)));
        let fresh = balance.payments.filter((payment) => !recorded.has(key(payment.id)));
        if (summed.length > 0) {
          const before = sum(summed.map((row) => row.amount));
          const now = sum(fresh.map((payment) => payment.cents));
          if (before !== now) {
            return [
              ...changes,
              differs(`${dollars(balance.totalPaidCents)} is paid there and ${dollars(sum(rows.map((row) => row.amount)))} here`),
            ];
          }
          fresh = [];
        }
        if (changes.length > 0) {
          return [...changes, ...notAdded(fresh, "another payment on the invoice changed there")];
        }

        const same = sameEntries(rows, fresh);
        for (const { row, payment } of same) {
          await tx.invoicePayment.update({
            where: { id: row.id },
            data: {
              externalPaymentId: payment.id,
              externalProvider: provider,
              reconciled: true,
              reconciledAt: new Date(),
            },
          });
        }
        fresh = fresh.filter((payment) => !same.some((entry) => entry.payment === payment));
        const onlyHere = rows.filter(
          (row) => !fromThere.includes(row) && !same.some((entry) => entry.row === row),
        );
        const collecting = isOutstanding(invoice.status);
        const paid = invoice.status === InvoiceStatus.PAID;
        const applied = await appliedCreditCents(tx, invoiceId);
        // An older version counted money and wrote no row for it.
        const rowless = invoice.amountPaid - sum(rows.map((row) => row.amount));

        if (!collecting && !paid) {
          return fresh.length > 0
            ? notAdded(fresh, `the invoice is ${invoice.status.replace(/_/g, " ").toLowerCase()}`)
            : "unchanged";
        }
        if (onlyHere.length > 0) {
          if (fresh.length > 0) {
            return notAdded(fresh, "a payment recorded here may be the same one");
          }
          return creditedCents !== applied
            ? [differs(`${dollars(creditedCents)} of credit is on it there and ${dollars(applied)} here`)]
            : "unchanged";
        }
        if (paid) {
          if (fresh.length > 0 && sum(fresh.map((payment) => payment.cents)) > rowless) {
            return notAdded(fresh, "the invoice is already paid");
          }
          return balance.amountDueCents > 0 && rowless === 0
            ? [differs(`${dollars(balance.amountDueCents)} is still owing there and it is paid here`)]
            : "unchanged";
        }
        if (invoice.amountPaid > balance.totalPaidCents) {
          return [differs(`${dollars(balance.totalPaidCents)} is paid there and ${dollars(invoice.amountPaid)} here`)];
        }

        const settled = balance.amountDueCents === 0;
        // The total there can be a cent or so from ours. Ours must still add up.
        const owing = invoice.totalIncGST - balance.totalPaidCents - creditedCents;
        const amountDue = settled ? 0 : owing > 0 ? owing : balance.amountDueCents;
        if (
          !settled &&
          fresh.length === 0 &&
          creditedCents === applied &&
          invoice.amountPaid === balance.totalPaidCents &&
          (nothingThere || invoice.amountDue === amountDue)
        ) {
          return "unchanged";
        }

        const lastPaid = Math.max(0, ...balance.payments.map((payment) => payment.date?.getTime() ?? 0));
        await tx.invoice.update({
          where,
          data: {
            amountPaid: balance.totalPaidCents,
            amountDue,
            ...(settled
              ? {
                  status: InvoiceStatus.PAID,
                  paidDate: balance.settledAt ?? (lastPaid > 0 ? new Date(lastPaid) : new Date()),
                }
              : { status: nothingThere ? InvoiceStatus.SENT : InvoiceStatus.PARTIALLY_PAID }),
          },
        });
        for (const payment of fresh) {
          if (payment.cents === 0) continue;
          const row: PaymentRow = {
            externalPaymentId: payment.id,
            amountCents: payment.cents,
            paymentDate: payment.date ?? balance.settledAt ?? new Date(),
            reference: payment.reference,
            notes: `Automatically recorded from ${provider}`,
          };
          const created = await createPaymentRow(tx, input, invoice, row);
          await auditPayment(tx, input, invoice.userId, row, created.id);
        }
        // Settled by money alone, an invoice needs no evidence of credit.
        if (creditCents > 0 || (!settled && creditedCents !== applied)) {
          const evidence: CreditEvidence = {
            provider,
            externalInvoiceId: input.externalInvoiceId,
            creditNotes: credit.notes,
            creditCents,
            otherCents: credit.otherCents,
            paidCents: balance.totalPaidCents,
            totalCents: invoice.totalIncGST,
          };
          await tx.invoiceAuditLog.create({
            data: {
              invoiceId,
              userId: invoice.userId,
              action: CREDIT_APPLIED_ACTION,
              description: `Credit applied in ${provider}: ${dollars(creditedCents)} (not recorded as a payment)`,
              metadata: { ...evidence, ...(input.webhookEventId ? { webhookEventId: input.webhookEventId } : {}) },
            },
          });
        }
        return settled ? "settled" : "part-paid";
      },
    );
    if (typeof result === "string") return result;
    for (const notice of result) await raiseAccountingNotice(invoiceId, notice);
    return "held";
  } finally {
    await closeStaleCheckouts(input.invoiceId);
  }
}
