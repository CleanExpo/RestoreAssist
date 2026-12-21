/**
 * Credit-note numbers: one sequence per business per year, never reused.
 *
 * Numbers come from CreditNoteSequence, one counter row per business owner per
 * year, incremented inside the transaction that creates the credit note. The
 * increment locks that row until the transaction ends, so two members of one
 * business creating credit notes at the same moment get consecutive numbers.
 * (A unique index on (userId, creditNoteNumber) cannot catch that case: the
 * two members have different user ids.)
 *
 * The counter never goes below the business's highest number already issued
 * this year, so credit notes created before the counter existed, or imported,
 * are never numbered over.
 *
 * Needs migration 20261221120000_ra_8069_credit_note_number_unique_per_owner,
 * which adds the counter and makes the number unique per owner instead of
 * across the platform (RA-8069).
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import type { InvoiceSequenceScope } from "@/lib/invoices/invoice-number";

export function creditNotePrefix(year: number): string {
  return `CN-${year}-`;
}

export function formatCreditNoteNumber(year: number, n: number): string {
  return `${creditNotePrefix(year)}${String(n).padStart(4, "0")}`;
}

/** The sequence part of a number from this year, or null for any other shape. */
export function creditNoteSequence(number: string, year: number): number | null {
  const prefix = creditNotePrefix(year);
  if (!number.startsWith(prefix)) return null;
  const rest = number.slice(prefix.length);
  if (!/^\d+$/.test(rest)) return null;
  return Number(rest);
}

function businessWhere(scope: InvoiceSequenceScope): Prisma.CreditNoteWhereInput {
  return scope.organizationId
    ? { OR: [{ userId: scope.ownerId }, { user: { organizationId: scope.organizationId } }] }
    : { userId: scope.ownerId };
}

/** The business's highest credit-note number this year, or 0. */
async function highestIssued(
  tx: Prisma.TransactionClient,
  scope: InvoiceSequenceScope,
  year: number,
): Promise<number> {
  const ours = await tx.creditNote.findMany({
    where: { ...businessWhere(scope), creditNoteNumber: { startsWith: creditNotePrefix(year) } },
    select: { creditNoteNumber: true },
  });
  // Highest by value, not by string: "CN-2026-10000" sorts before "CN-2026-9999".
  return ours.reduce((max, row) => {
    const n = creditNoteSequence(row.creditNoteNumber, year);
    return n !== null && n > max ? n : max;
  }, 0);
}

/**
 * Take the next number from the business's credit-note counter. Call inside
 * the same transaction that creates the credit note.
 */
export async function issueCreditNoteNumber(
  tx: Prisma.TransactionClient,
  scope: InvoiceSequenceScope,
  year: number,
): Promise<string> {
  const seq = await tx.creditNoteSequence.upsert({
    where: { userId_year: { userId: scope.ownerId, year } },
    update: { lastNumber: { increment: 1 } },
    create: { userId: scope.ownerId, year, lastNumber: 1 },
  });

  const floor = await highestIssued(tx, scope, year);
  if (seq.lastNumber > floor) return formatCreditNoteNumber(year, seq.lastNumber);

  const next = floor + 1;
  await tx.creditNoteSequence.update({ where: { id: seq.id }, data: { lastNumber: next } });
  return formatCreditNoteNumber(year, next);
}

function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "P2002";
}

/**
 * Create a credit note under the business's next number, in one transaction.
 * Two businesses' first credit notes in a year can race to create their
 * counter rows, or a number can already be taken by an imported credit note
 * the counter has not seen; either is a unique violation, and the retry
 * re-reads and takes the next number.
 */
export async function createWithIssuedCreditNoteNumber<T>(
  db: Pick<PrismaClient, "$transaction">,
  scope: InvoiceSequenceScope,
  year: number,
  create: (tx: Prisma.TransactionClient, creditNoteNumber: string) => Promise<T>,
  attempts = 3,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.$transaction(async (tx) =>
        create(tx, await issueCreditNoteNumber(tx, scope, year)),
      );
    } catch (error) {
      if (!isUniqueViolation(error) || attempt >= attempts) throw error;
    }
  }
}
