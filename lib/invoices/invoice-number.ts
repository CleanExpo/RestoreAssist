/**
 * One invoice number sequence per BUSINESS.
 *
 * Numbers used to come from a sequence keyed on the user raising the
 * invoice, so an owner and a manager in one business each issued
 * RA-2026-0001 (Xero and the books then hold two invoices with one number).
 * The sequence row is now the organisation owner's; a user with no
 * organisation keeps their own. The upsert increment locks that one row, so
 * concurrent invoices in one business still get distinct numbers.
 *
 * Switching from per-user to per-business sequences must not reissue a
 * number a colleague already used this year, so a number is always placed
 * above the highest number any member's old sequence reached.
 *
 * No schema change: InvoiceSequence stays @@unique([userId, year]); only
 * whose userId keys it changes.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getOrganizationOwner } from "@/lib/organization-credits";

const DEFAULT_PREFIX = "RA";

/** Whose sequence numbers this caller's invoices, resolved before the transaction. */
export interface InvoiceSequenceScope {
  ownerId: string;
  organizationId: string | null;
}

export async function invoiceSequenceScope(userId: string): Promise<InvoiceSequenceScope> {
  const ownerId = (await getOrganizationOwner(userId)) ?? userId;
  const owner = await prisma.user.findUnique({
    where: { id: ownerId },
    select: { organizationId: true },
  });
  return { ownerId, organizationId: owner?.organizationId ?? null };
}

export interface IssuedInvoiceNumber {
  prefix: string;
  lastNumber: number;
  /** e.g. "RA-2026-0042" */
  invoiceNumber: string;
}

export function formatInvoiceNumber(prefix: string, year: number, n: number): string {
  return `${prefix}-${year}-${String(n).padStart(4, "0")}`;
}

/**
 * Take the next number from the business's sequence. Call inside the same
 * transaction that creates the invoice.
 */
export async function issueInvoiceNumber(
  tx: Prisma.TransactionClient,
  scope: InvoiceSequenceScope,
  year: number,
): Promise<IssuedInvoiceNumber> {
  let seq = await tx.invoiceSequence.upsert({
    where: { userId_year: { userId: scope.ownerId, year } },
    update: { lastNumber: { increment: 1 } },
    create: { userId: scope.ownerId, year, prefix: DEFAULT_PREFIX, lastNumber: 1 },
  });

  if (scope.organizationId) {
    const colleagues = await tx.invoiceSequence.aggregate({
      where: {
        year,
        userId: { not: scope.ownerId },
        user: { organizationId: scope.organizationId },
      },
      _max: { lastNumber: true },
    });
    const floor = colleagues._max.lastNumber ?? 0;
    if (seq.lastNumber <= floor) {
      seq = await tx.invoiceSequence.update({
        where: { id: seq.id },
        data: { lastNumber: floor + 1 },
      });
    }
  }

  return {
    prefix: seq.prefix,
    lastNumber: seq.lastNumber,
    invoiceNumber: formatInvoiceNumber(seq.prefix, year, seq.lastNumber),
  };
}

/**
 * After a number conflict (for example invoices imported with numbers the
 * sequence never issued), move the business's sequence to the highest number
 * any member's invoice already carries this year, so the retry issues a free one.
 */
export async function resyncInvoiceSequence(
  scope: InvoiceSequenceScope,
  year: number,
): Promise<void> {
  const prefix = DEFAULT_PREFIX;
  const members = scope.organizationId
    ? { OR: [{ userId: scope.ownerId }, { user: { organizationId: scope.organizationId } }] }
    : { userId: scope.ownerId };
  const latest = await prisma.invoice.findFirst({
    where: { ...members, invoiceNumber: { startsWith: `${prefix}-${year}-` } },
    select: { invoiceNumber: true },
    orderBy: { invoiceNumber: "desc" },
  });
  const parsed = latest
    ? parseInt(latest.invoiceNumber.replace(`${prefix}-${year}-`, ""), 10)
    : 0;
  const maxNum = Number.isNaN(parsed) ? 0 : parsed;
  await prisma.invoiceSequence.upsert({
    where: { userId_year: { userId: scope.ownerId, year } },
    update: { lastNumber: maxNum },
    create: { userId: scope.ownerId, year, prefix, lastNumber: maxNum },
  });
}
