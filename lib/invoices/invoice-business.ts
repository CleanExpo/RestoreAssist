/**
 * Which business an invoice's card money belongs to.
 *
 * An invoice linked to a workspace belongs to that workspace. Most invoices are
 * not linked, and they must stay that way: bookkeeping sync and its webhooks
 * match `Invoice.workspaceId` to the connection's workspace exactly, null
 * included, and an ordinary Xero, QuickBooks or MYOB connection has none.
 *
 * An unlinked invoice belongs to the business its creator was in when it was
 * made (`getResourceTenantOwner`), never one they joined later. When that
 * cannot be proven there is no business, and nothing is taken or recorded.
 */
import { getReadyWorkspaceOwnedBy } from "@/lib/entitlements/require-addon";
import { getResourceTenantOwner } from "@/lib/organization-credits";
import { prisma } from "@/lib/prisma";

export interface InvoiceOrigin {
  workspaceId: string | null;
  userId: string;
  createdAt: Date;
}

/** The workspace that may take a card payment for this invoice now. */
export async function invoicePaymentWorkspaceId(
  invoice: InvoiceOrigin,
): Promise<string | null> {
  if (invoice.workspaceId) return invoice.workspaceId;
  const ownerId = await getResourceTenantOwner(invoice.userId, invoice.createdAt);
  return ownerId ? ((await getReadyWorkspaceOwnedBy(ownerId))?.id ?? null) : null;
}

/**
 * Does this connected Stripe account belong to an UNLINKED invoice's business?
 * The money has already arrived, so the workspace need not still be READY.
 */
export async function unlinkedInvoiceOwnsAccount(
  invoice: Pick<InvoiceOrigin, "userId" | "createdAt">,
  connectedAccountId: string,
): Promise<boolean> {
  const holder = await prisma.workspace.findUnique({
    where: { stripeConnectAccountId: connectedAccountId },
    select: { ownerId: true },
  });
  if (!holder) return false;
  return (
    (await getResourceTenantOwner(invoice.userId, invoice.createdAt)) === holder.ownerId
  );
}

/** Is this person in `ownerId`'s business today, as its owner or a member? */
export async function worksFor(userId: string, ownerId: string): Promise<boolean> {
  if (userId === ownerId) return true;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { organization: { select: { ownerId: true } } },
  });
  return user?.organization?.ownerId === ownerId;
}

/** The owner to tell about an unlinked invoice, or null when unproven. */
export async function unlinkedInvoiceOwnerId(invoiceId: string): Promise<string | null> {
  const invoice = await prisma.invoice.findUnique({
    where: { id: invoiceId },
    select: { userId: true, createdAt: true },
  });
  return invoice ? getResourceTenantOwner(invoice.userId, invoice.createdAt) : null;
}
