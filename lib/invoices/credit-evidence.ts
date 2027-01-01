/**
 * RA-8807: what is kept when a credit in the accounting system takes something
 * off an invoice. An InvoiceAuditLog entry, written by
 * lib/invoices/external-payment.ts in the transaction that changes the balance.
 * Read by the claim step "Record payment", and by every check that a balance
 * adds up. It is not a payment and is in no money-received figure.
 */

import type { InvoiceBalance } from "@/lib/invoices/chargeable";

export const CREDIT_APPLIED_ACTION = "credit_applied";

export type CreditEvidence = {
  provider: string;
  externalInvoiceId: string;
  creditNotes: { id: string; number: string | null; cents: number }[];
  creditCents: number;
  /** Prepayments and overpayments applied: also not in amountPaid. */
  otherCents: number;
  /** Money received on the invoice at that moment. */
  paidCents: number;
  totalCents: number;
};

/** Does this stored entry show credit notes alone covering the whole total? */
export function creditCoversTotal(metadata: unknown, totalIncGST: number): boolean {
  const stored = metadata as Partial<CreditEvidence> | null;
  return totalIncGST > 0 && stored?.creditCents === totalIncGST && stored.paidCents === 0;
}

interface AuditReader {
  invoiceAuditLog: {
    findFirst(args: {
      where: { invoiceId: string; action: string };
      orderBy: { createdAt: "desc" };
      select: { metadata: true };
    }): Promise<{ metadata: unknown } | null>;
  };
}

/** Credit applied to the invoice so far, in cents: the newest entry holds the running total. */
export async function appliedCreditCents(db: AuditReader, invoiceId: string): Promise<number> {
  const entry = await db.invoiceAuditLog.findFirst({
    where: { invoiceId, action: CREDIT_APPLIED_ACTION },
    orderBy: { createdAt: "desc" },
    select: { metadata: true },
  });
  const stored = entry?.metadata as Partial<CreditEvidence> | null | undefined;
  const cents = (stored?.creditCents ?? 0) + (stored?.otherCents ?? 0);
  return Number.isSafeInteger(cents) && cents > 0 ? cents : 0;
}

/**
 * The invoice with its applied credit, ready for isChargeable. Only a balance
 * that does not add up without one is looked up.
 */
export async function withAppliedCredit<T extends InvoiceBalance & { id: string }>(
  db: AuditReader,
  invoice: T,
): Promise<T & { creditedCents: number }> {
  const addsUp = invoice.amountPaid + invoice.amountDue === invoice.totalIncGST;
  return { ...invoice, creditedCents: addsUp ? 0 : await appliedCreditCents(db, invoice.id) };
}
