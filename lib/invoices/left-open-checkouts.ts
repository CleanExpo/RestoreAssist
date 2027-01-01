/**
 * Closes the payment pages that a stopped writer left open.
 *
 * Everything that changes what an invoice owes saves the change and then calls
 * closeStaleCheckouts. Stripe cannot take part in the database transaction, so
 * if the server stops between the two, the page for the old balance stays open
 * and the customer can still pay it. Many of those writers never come back: an
 * invoice already marked paid is not looked at again. So the close cannot
 * depend on any of them, and this looks at the invoices instead.
 *
 * It runs at the start of the sync-xero-payments job, every 15 minutes, for
 * every business whether or not it uses Xero. That is about twice in the life
 * of one page. What is left is a server stop followed by a payment before the
 * next run: the webhook refuses it and the business is told (payment-alerts.ts).
 */
import { closeStaleCheckouts } from "@/lib/invoices/checkout-session";
import { prisma } from "@/lib/prisma";

/**
 * A page lasts 31 minutes (checkout-session.ts), so one opened before this has
 * expired by itself. checkout-session.test.ts fails if pages ever last longer.
 */
export const LOOK_BACK_MS = 41 * 60 * 1000;
/** closeStaleCheckouts waits only briefly on Stripe, and only for a stale page. */
const AT_ONCE = 10;

/**
 * Returns how many invoices were checked. Throws when they cannot be listed, so
 * the job is recorded as failed. A page that cannot be closed is raised with
 * its business by closeStaleCheckouts, and is tried again on the next run.
 */
export async function closeLeftOpenCheckouts(): Promise<number> {
  const opened = await prisma.invoiceAuditLog.findMany({
    where: {
      action: "checkout_created",
      createdAt: { gt: new Date(Date.now() - LOOK_BACK_MS) },
    },
    select: { invoiceId: true },
  });
  const invoiceIds = [...new Set(opened.map((row) => row.invoiceId))];
  for (let i = 0; i < invoiceIds.length; i += AT_ONCE) {
    await Promise.all(invoiceIds.slice(i, i + AT_ONCE).map((id) => closeStaleCheckouts(id)));
  }
  return invoiceIds.length;
}
