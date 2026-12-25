import { isOutstanding } from "@/lib/invoice-status";

export interface InvoiceBalance {
  status: string;
  totalIncGST: number;
  amountPaid: number;
  amountDue: number;
  /** Credit applied in the accounting system: see withAppliedCredit. */
  creditedCents?: number;
}

/** Money received, credit applied and what is owing make up the whole total. */
export function balanceAddsUp(invoice: Omit<InvoiceBalance, "status">): boolean {
  return invoice.amountPaid + (invoice.creditedCents ?? 0) + invoice.amountDue === invoice.totalIncGST;
}

/**
 * Whether this invoice's balance can be paid online. The one rule for both
 * sides of a payment: the checkouts ask it before they charge, and the Stripe
 * webhook asks it before it records (reconcile-stripe-payment-intent.ts). An
 * invoice that fails it must never reach Stripe, because the money would be
 * taken and then refused a place in the books.
 *
 * Chargeable means sent and still owing (never a draft, paid, cancelled,
 * written-off or refunded invoice), with a balance that adds up: a payment of
 * `amountDue` must bring the invoice to exactly paid.
 */
export function isChargeable(invoice: InvoiceBalance): boolean {
  return (
    isOutstanding(invoice.status) &&
    Number.isInteger(invoice.amountDue) &&
    invoice.amountDue > 0 &&
    balanceAddsUp(invoice)
  );
}
