import type { Prisma } from "@prisma/client";

/**
 * Payments on the invoices in reach, and split payments with no invoice of
 * their own when every share is on one of those invoices. Any unreconciled
 * payment blocks closing a job, so each has to be reachable here.
 */
export function ownPayments(reach: Prisma.InvoiceWhereInput) {
  const mine = { invoice: reach };
  return {
    OR: [mine, { invoiceId: null, allocations: { some: mine, every: mine } }],
  } satisfies Prisma.InvoicePaymentWhereInput;
}
