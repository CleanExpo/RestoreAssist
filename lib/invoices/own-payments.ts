import type { Prisma } from "@prisma/client";

/**
 * Payments this account may see and reconcile: those on its own invoice, and
 * split payments with no invoice of their own when every share is on one of
 * its invoices. An unreconciled split payment blocks closing a job, so it has
 * to be reachable here.
 */
export function ownPayments(userId: string) {
  const mine = { invoice: { userId } };
  return {
    OR: [mine, { invoiceId: null, allocations: { some: mine, every: mine } }],
  } satisfies Prisma.InvoicePaymentWhereInput;
}
