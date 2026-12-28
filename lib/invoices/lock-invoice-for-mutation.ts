/**
 * RA-8273 — the one rule for "may this invoice be changed?".
 *
 * An invoice is edited only while DRAFT, and deleted only while DRAFT or
 * CANCELLED (never after it has been issued to the customer). The status is
 * read here, under `SELECT ... FOR UPDATE` on the invoice row, inside the same
 * transaction that then writes. A status read before the transaction can be
 * stale by the time the lock is granted: a second connection may have
 * committed SENT in between. That gap let a stale draft edit replace the lines
 * of an invoice the customer already held (D-025 locked the row but never
 * looked at the status again).
 *
 * Every route that edits or deletes an invoice calls this first inside its
 * transaction and writes only if it returns. Do not check `isDraft` on a row
 * read outside the transaction and treat that as the gate; it is only a fast
 * early answer.
 */
import { Prisma } from "@prisma/client";
import { isCancelled, isDraft } from "@/lib/invoice-status";

export type InvoiceMutation = "edit" | "delete";

const MAY_MUTATE: Record<InvoiceMutation, (status: string) => boolean> = {
  edit: isDraft,
  delete: (status) => isDraft(status) || isCancelled(status),
};

/**
 * Thrown inside the transaction, so it rolls back. `status` is the status read
 * under the lock, or null when the invoice no longer exists for this owner.
 */
export class InvoiceNotMutableError extends Error {
  constructor(
    readonly mutation: InvoiceMutation,
    readonly status: string | null,
    /** True while its email is on the way to the customer. */
    readonly sending = false,
  ) {
    super(
      status === null
        ? "Invoice not found"
        : sending
          ? "Invoice is being sent"
          : `Invoice in status ${status} cannot be ${mutation === "edit" ? "edited" : "deleted"}`,
    );
    this.name = "InvoiceNotMutableError";
  }
}

export async function lockInvoiceForMutation(
  tx: Prisma.TransactionClient,
  args: { id: string; userId: string; mutation: InvoiceMutation },
): Promise<{ status: string }> {
  const rows = await tx.$queryRaw<Array<{ status: string }>>(
    Prisma.sql`SELECT "status"::text AS "status" FROM "Invoice" WHERE "id" = ${args.id} AND "userId" = ${args.userId} FOR UPDATE`,
  );
  const status = rows[0]?.status ?? null;
  if (status === null || !MAY_MUTATE[args.mutation](status)) {
    throw new InvoiceNotMutableError(args.mutation, status);
  }
  if (await invoiceIsBeingSent(tx, args.id)) {
    throw new InvoiceNotMutableError(args.mutation, status, true);
  }
  return { status };
}

/**
 * RA-9326 — an invoice stays DRAFT until the email provider answers. Without a
 * mark, it could be changed, or deleted and raised again, while the customer
 * was being sent it. The send route writes `sending` before it hands over the
 * email, then `sent`, or `send_failed` only when the provider refused it. When
 * nobody can say whether it went, the mark is left to run out.
 */
const SEND_WINDOW_MS = 2 * 60_000;

async function invoiceIsBeingSent(
  tx: Prisma.TransactionClient,
  invoiceId: string,
): Promise<boolean> {
  const last = await tx.invoiceAuditLog.findFirst({
    where: {
      invoiceId,
      action: { in: ["sending", "sent", "send_failed"] },
      createdAt: { gt: new Date(Date.now() - SEND_WINDOW_MS) },
    },
    orderBy: { createdAt: "desc" },
    select: { action: true },
  });
  return last?.action === "sending";
}

/** Thrown when the invoice cannot be sent now. */
export class InvoiceSendRefused extends Error {}

/** Mark the invoice as on its way, if it is still what was read. */
export async function reserveInvoiceSend(
  tx: Prisma.TransactionClient,
  args: {
    id: string;
    userId: string;
    updatedAt: Date;
    recipient: string;
    /** A new customer link, saved now so it works however the send ends. */
    link: {
      publicToken: string;
      publicTokenExpiresAt: Date;
      publicTokenRotatedAt: Date;
    } | null;
  },
): Promise<void> {
  await tx.$queryRaw(
    Prisma.sql`SELECT "id" FROM "Invoice" WHERE "id" = ${args.id} FOR UPDATE`,
  );
  if (await invoiceIsBeingSent(tx, args.id)) {
    throw new InvoiceSendRefused("This invoice is already being sent");
  }
  // The email was written from the row as read. If that has changed since, it
  // would describe an invoice that no longer exists.
  const unchanged = await tx.invoice.count({
    where: { id: args.id, updatedAt: args.updatedAt },
  });
  if (unchanged !== 1) {
    throw new InvoiceSendRefused(
      "This invoice has changed. Refresh it, then send it again",
    );
  }
  if (args.link) {
    await tx.invoice.update({
      where: { id: args.id },
      data: {
        publicToken: args.link.publicToken,
        publicTokenExpiresAt: args.link.publicTokenExpiresAt,
        publicTokenRotatedAt: args.link.publicTokenRotatedAt,
      },
    });
  }
  await tx.invoiceAuditLog.create({
    data: {
      invoiceId: args.id,
      userId: args.userId,
      action: "sending",
      description: `Sending invoice to ${args.recipient}`,
    },
  });
}
