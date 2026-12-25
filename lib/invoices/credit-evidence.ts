/**
 * RA-8807: what is kept when a credit note in the accounting system settles an
 * invoice. An InvoiceAuditLog entry, written by lib/invoices/external-payment.ts
 * in the transaction that settles the invoice, and read by the claim step
 * "Record payment". It is not a payment and is in no money-received figure.
 */

export const CREDIT_APPLIED_ACTION = "credit_applied";

export type CreditEvidence = {
  provider: string;
  externalInvoiceId: string;
  creditNotes: { id: string; number: string | null; cents: number }[];
  creditCents: number;
  /** Money received on the invoice when it was settled. */
  paidCents: number;
  totalCents: number;
};

/** Does this stored entry show credit notes alone covering the whole total? */
export function creditCoversTotal(metadata: unknown, totalIncGST: number): boolean {
  const stored = metadata as Partial<CreditEvidence> | null;
  return totalIncGST > 0 && stored?.creditCents === totalIncGST && stored.paidCents === 0;
}
