/**
 * Reads money and dates from Xero API responses (RA-8807). Xero amounts are
 * decimal dollars; Invoice amounts are integer cents.
 */

import type { ExternalCredit } from "@/lib/invoices/external-payment";

/** Null when unreadable, or when an amount that is not zero would round to zero. */
export function xeroDollarsToCents(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && (value === 0 || Math.round(value * 100) !== 0)
    ? Math.round(value * 100)
    : null;
}

/**
 * Xero's JSON writes dates as "/Date(1511827200000+0000)/", which `new Date()`
 * cannot read; ISO text is accepted too. Null when absent or unreadable.
 */
export function parseXeroDate(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const ticks = /^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/.exec(value);
  const date = new Date(ticks ? Number(ticks[1]) : value);
  return Number.isNaN(date.getTime()) ? null : date;
}

type Raw = Record<string, unknown>;

export interface XeroInvoiceRecord {
  /** Voided or deleted in Xero: it owes nothing there, but nobody settled it. */
  voided: boolean;
  totalPaidCents: number;
  amountDueCents: number;
  currency: string | null;
  /** The day Xero says the invoice was settled. */
  settledAt: Date | null;
  /** Every payment Xero lists on the invoice; null when it gave no list. */
  paymentIds: string[] | null;
  credit: ExternalCredit | null;
}

/**
 * What Xero credited to the invoice, or null when it does not say.
 *
 * AmountCredited adds up credit notes, overpayments and prepayments
 * (developer.xero.com/documentation/api/accounting/invoices). The last two are
 * money, so only the notes listed on the invoice, each by its AppliedAmount,
 * count as credit notes. A note's own Total can be spread over other invoices.
 */
function readCredit(raw: Raw): ExternalCredit | null {
  const credited = xeroDollarsToCents(raw.AmountCredited);
  if (credited === null) return null;
  const listed = Array.isArray(raw.CreditNotes) ? (raw.CreditNotes as Raw[]) : [];
  const notes = listed.map((note) => {
    const cents = xeroDollarsToCents(note?.AppliedAmount);
    if (typeof note?.CreditNoteID !== "string" || cents === null || cents < 0) {
      throw new Error("Xero listed a credit note without its id or applied amount");
    }
    return {
      id: note.CreditNoteID,
      number: typeof note.CreditNoteNumber === "string" ? note.CreditNoteNumber : null,
      cents,
    };
  });
  const otherCents = credited - notes.reduce((sum, note) => sum + note.cents, 0);
  const hasOther = [raw.Overpayments, raw.Prepayments].some(
    (list) => Array.isArray(list) && list.length > 0,
  );
  if (otherCents < 0 || (otherCents > 0 && !hasOther)) {
    throw new Error("Xero's credited amount does not match the credits it lists");
  }
  return { notes, otherCents };
}

/**
 * The one invoice asked for, from an Invoices/{id} answer. Throws when the
 * answer is not that invoice or lacks its amounts: a missing AmountDue must
 * never be read as 0, which would settle a part-paid invoice.
 */
export function readXeroInvoiceRecord(body: unknown, xeroInvoiceId: string): XeroInvoiceRecord {
  const list = (body as Raw | null)?.Invoices;
  const raw = Array.isArray(list) && list.length === 1 ? (list[0] as Raw | null) : null;
  // Xero ids are GUIDs, which compare without case.
  if (!raw || String(raw.InvoiceID).toLowerCase() !== xeroInvoiceId.toLowerCase()) {
    throw new Error(`Xero did not return invoice ${xeroInvoiceId}`);
  }
  const totalPaidCents = xeroDollarsToCents(raw.AmountPaid);
  const amountDueCents = xeroDollarsToCents(raw.AmountDue);
  if (totalPaidCents === null || amountDueCents === null) {
    throw new Error(`Xero returned no balance for invoice ${xeroInvoiceId}`);
  }
  return {
    voided: raw.Status === "VOIDED" || raw.Status === "DELETED",
    totalPaidCents,
    amountDueCents,
    currency: typeof raw.CurrencyCode === "string" ? raw.CurrencyCode : null,
    settledAt: parseXeroDate(raw.FullyPaidOnDate),
    paymentIds: Array.isArray(raw.Payments)
      ? (raw.Payments as Raw[]).flatMap((p) => (typeof p?.PaymentID === "string" ? [p.PaymentID] : []))
      : null,
    credit: readCredit(raw),
  };
}
