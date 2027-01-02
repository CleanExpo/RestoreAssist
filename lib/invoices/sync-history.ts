/**
 * What an invoice's history says of the accounting systems it was sent to. Its
 * own columns name only the last one. Written by app/api/invoices/[id]/sync.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

const sameSystem = (provider: string) =>
  Prisma.sql`"action" IN ('sync_completed', 'sync_failed') AND upper("metadata"->>'provider') = ${provider}`;

/**
 * Which invoice this one is in the company connected now, or null. A business
 * can change systems, or companies, and come back. Every sync notes the
 * company since this was written; one that doesn't say counts for the systems
 * whose ids are never used twice, which QuickBooks's are.
 */
export async function idThere(
  provider: string,
  company: string | null,
  invoice: { id: string; externalInvoiceId: string | null; externalSyncProvider: string | null },
): Promise<string | null> {
  const linked =
    invoice.externalInvoiceId &&
    (!invoice.externalSyncProvider || invoice.externalSyncProvider.toUpperCase() === provider)
      ? invoice.externalInvoiceId
      : null;
  if (linked) {
    const [noted] = await prisma.$queryRaw<{ company: string | null }[]>(Prisma.sql`
      SELECT "metadata"->>'company' AS "company" FROM "InvoiceAuditLog"
      WHERE "invoiceId" = ${invoice.id} AND ${sameSystem(provider)}
        AND "metadata"->>'externalInvoiceId' = ${linked}
      ORDER BY "createdAt" DESC LIMIT 1`);
    if (!noted?.company || noted.company === company) return linked;
  }
  const [before] = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT "metadata"->>'externalInvoiceId' AS "id" FROM "InvoiceAuditLog"
    WHERE "invoiceId" = ${invoice.id} AND ${sameSystem(provider)}
      AND coalesce("metadata"->>'externalInvoiceId', '') <> ''
      AND ("metadata"->>'company' = ${company}
        OR ("metadata"->>'company' IS NULL AND ${provider} <> 'QUICKBOOKS'))
    ORDER BY "createdAt" DESC LIMIT 1`);
  return before?.id ?? null;
}

/**
 * When the first try began that may have made the invoice there without our
 * hearing of it, or null. A try that finished since has found it.
 */
export async function triedSince(provider: string, company: string | null, invoiceId: string): Promise<Date | null> {
  const [first] = await prisma.$queryRaw<{ since: string | null }[]>(Prisma.sql`
    SELECT min("metadata"->>'unknownSince') AS "since" FROM "InvoiceAuditLog"
    WHERE "invoiceId" = ${invoiceId} AND ${sameSystem(provider)}
      AND "metadata"->>'company' IS NOT DISTINCT FROM ${company}
      AND "createdAt" > coalesce((
        SELECT max("createdAt") FROM "InvoiceAuditLog"
        WHERE "invoiceId" = ${invoiceId} AND "action" = 'sync_completed'
          AND upper("metadata"->>'provider') = ${provider}
          AND "metadata"->>'company' IS NOT DISTINCT FROM ${company}
      ), '-infinity'::timestamp)`);
  return first?.since ? new Date(first.since) : null;
}

/** The try before stopped without an end, so nobody knows what it did there. */
export async function noteStoppedTry(invoiceId: string, userId: string) {
  const last = await prisma.invoiceAuditLog.findFirst({
    where: { invoiceId, action: { in: ["sync_initiated", "sync_completed", "sync_failed"] } },
    orderBy: { createdAt: "desc" },
    select: { action: true, metadata: true, createdAt: true },
  });
  // It stopped before it had sent anything, or after it had noted how it went.
  if (last?.action !== "sync_initiated") return;
  await prisma.invoiceAuditLog.create({
    data: {
      invoiceId,
      userId,
      action: "sync_failed",
      description: "A sync stopped before it finished",
      metadata: {
        ...(last.metadata as Prisma.JsonObject | null),
        unknownSince: last.createdAt.toISOString(),
      },
    },
  });
}
