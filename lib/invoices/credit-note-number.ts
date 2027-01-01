/**
 * Credit-note numbers: one sequence per business, and never a collision.
 *
 * `CreditNote.creditNoteNumber` is unique across the WHOLE database, not per
 * business. The route used to number from `count(this user's credit notes) + 1`,
 * so once any business held CN-2026-0001, every other business's first credit
 * note failed the unique index with a 500. The count also ignored the year and
 * reissued a number after a deletion.
 *
 * Until a migration makes the number unique per business (owner-gated), this
 * numbers from the business's own highest number this year and skips any
 * number another business already holds. A business's sequence can therefore
 * have gaps; the ATO does not require credit notes to be consecutive.
 *
 * Only numbers are read across businesses, to test them for use; no other
 * business's record leaves the server.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import type { InvoiceSequenceScope } from "@/lib/invoices/invoice-number";

type Db = Pick<PrismaClient, "creditNote"> | Pick<Prisma.TransactionClient, "creditNote">;

/** How many numbers past the business's highest are tested in one read. */
export const CREDIT_NOTE_PROBE_WINDOW = 50;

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

/** The business's next credit-note number that no business holds yet. */
export async function nextFreeCreditNoteNumber(
  db: Db,
  scope: InvoiceSequenceScope,
  year: number,
): Promise<string> {
  const prefix = creditNotePrefix(year);
  const ours = await db.creditNote.findMany({
    where: { ...businessWhere(scope), creditNoteNumber: { startsWith: prefix } },
    select: { creditNoteNumber: true },
  });
  // Highest by value, not by string: "CN-2026-10000" sorts before "CN-2026-9999".
  const highest = ours.reduce((max, row) => {
    const n = creditNoteSequence(row.creditNoteNumber, year);
    return n !== null && n > max ? n : max;
  }, 0);

  for (let start = highest + 1; ; start += CREDIT_NOTE_PROBE_WINDOW) {
    const candidates = Array.from({ length: CREDIT_NOTE_PROBE_WINDOW }, (_, i) =>
      formatCreditNoteNumber(year, start + i),
    );
    const taken = await db.creditNote.findMany({
      where: { creditNoteNumber: { in: candidates } },
      select: { creditNoteNumber: true },
    });
    const takenSet = new Set(taken.map((t) => t.creditNoteNumber));
    const free = candidates.find((c) => !takenSet.has(c));
    if (free) return free;
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "P2002";
}

/**
 * Create a credit note under the next free number. Two concurrent creates can
 * pick the same number; the loser re-reads and takes the next one.
 */
export async function createWithFreeCreditNoteNumber<T>(
  db: Db,
  scope: InvoiceSequenceScope,
  year: number,
  create: (creditNoteNumber: string) => Promise<T>,
  attempts = 3,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const number = await nextFreeCreditNoteNumber(db, scope, year);
    try {
      return await create(number);
    } catch (error) {
      if (!isUniqueViolation(error) || attempt >= attempts) throw error;
    }
  }
}
