/**
 * RA-7644 — per-business invoice and credit-note numbering.
 *
 * One continuous series per billing business, keyed by `seriesKey`
 * (organisation owner user id, or the solo user's id). Allocation uses an
 * INSERT .. ON CONFLICT row lock inside the caller's transaction so concurrent
 * issuers serialise and rolled-back work does not consume numbers.
 */
import type { Prisma } from "@prisma/client";

const INVOICE_PAD = 4;
const CREDIT_PAD = 4;

/**
 * Business key for numbering — organisation.ownerId, else the actor's user id.
 *
 * Do not use `getOrganizationOwner`: an ADMIN's own id is returned even when
 * they belong to someone else's organisation (RA-7644).
 */
export async function resolveBillingSeriesKey(
  tx: Prisma.TransactionClient,
  actorUserId: string,
): Promise<string> {
  const user = await tx.user.findUnique({
    where: { id: actorUserId },
    select: {
      id: true,
      organization: { select: { ownerId: true } },
    },
  });
  if (!user) {
    throw new Error("User not found for billing series resolution");
  }
  return user.organization?.ownerId ?? user.id;
}

export function formatInvoiceNumber(value: number): string {
  return `INV-${String(value).padStart(INVOICE_PAD, "0")}`;
}

export function formatCreditNoteNumber(value: number): string {
  return `CN-${String(value).padStart(CREDIT_PAD, "0")}`;
}

/**
 * Highest numeric suffix already issued for a document number in this business.
 * Understands INV-0001, CN-0001, RA-2026-0001, CN-2026-0001, and INV-0001-V.
 */
export function parseBillingDocumentSuffix(documentNumber: string): number | null {
  const stripped = documentNumber.replace(/-V\d*$/i, "");
  const match = stripped.match(
    /^(?:INV|CN|RA)(?:-\d{4})?-(\d+)$/i,
  );
  if (!match) return null;
  const n = parseInt(match[1], 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export interface AllocatedInvoiceNumber {
  invoiceNumber: string;
  seriesKey: string;
  sequenceValue: number;
}

export interface AllocatedCreditNoteNumber {
  creditNoteNumber: string;
  seriesKey: string;
  sequenceValue: number;
}

/** Next tax-invoice number for the business series inside `tx`. */
export async function allocateInvoiceNumber(
  tx: Prisma.TransactionClient,
  seriesKey: string,
): Promise<AllocatedInvoiceNumber> {
  const rows = await tx.$queryRaw<{ lastInvoiceNumber: number }[]>`
    INSERT INTO "BillingSeriesSequence" ("seriesKey", "lastInvoiceNumber", "lastCreditNoteNumber", "updatedAt")
    VALUES (${seriesKey}, 1, 0, now())
    ON CONFLICT ("seriesKey") DO UPDATE
      SET "lastInvoiceNumber" = "BillingSeriesSequence"."lastInvoiceNumber" + 1,
          "updatedAt" = now()
    RETURNING "lastInvoiceNumber"`;
  const sequenceValue = Number(rows[0]?.lastInvoiceNumber);
  if (!Number.isInteger(sequenceValue) || sequenceValue < 1) {
    throw new Error("Invoice number allocation returned no value");
  }
  return {
    seriesKey,
    sequenceValue,
    invoiceNumber: formatInvoiceNumber(sequenceValue),
  };
}

/** Next credit-note number for the business series inside `tx`. */
export async function allocateCreditNoteNumber(
  tx: Prisma.TransactionClient,
  seriesKey: string,
): Promise<AllocatedCreditNoteNumber> {
  const rows = await tx.$queryRaw<{ lastCreditNoteNumber: number }[]>`
    INSERT INTO "BillingSeriesSequence" ("seriesKey", "lastInvoiceNumber", "lastCreditNoteNumber", "updatedAt")
    VALUES (${seriesKey}, 0, 1, now())
    ON CONFLICT ("seriesKey") DO UPDATE
      SET "lastCreditNoteNumber" = "BillingSeriesSequence"."lastCreditNoteNumber" + 1,
          "updatedAt" = now()
    RETURNING "lastCreditNoteNumber"`;
  const sequenceValue = Number(rows[0]?.lastCreditNoteNumber);
  if (!Number.isInteger(sequenceValue) || sequenceValue < 1) {
    throw new Error("Credit note number allocation returned no value");
  }
  return {
    seriesKey,
    sequenceValue,
    creditNoteNumber: formatCreditNoteNumber(sequenceValue),
  };
}

/**
 * Re-sync counters when the ledger is ahead of `BillingSeriesSequence` (import,
 * failed migration seed, or restore). Safe to call before a single retry.
 */
export async function repairBillingSeriesCounters(
  tx: Prisma.TransactionClient,
  seriesKey: string,
): Promise<void> {
  const [invoices, creditNotes] = await Promise.all([
    tx.invoice.findMany({
      where: { seriesKey },
      select: { invoiceNumber: true },
    }),
    tx.creditNote.findMany({
      where: { seriesKey },
      select: { creditNoteNumber: true },
    }),
  ]);

  let maxInvoice = 0;
  for (const row of invoices) {
    const n = parseBillingDocumentSuffix(row.invoiceNumber);
    if (n !== null) maxInvoice = Math.max(maxInvoice, n);
  }

  let maxCredit = 0;
  for (const row of creditNotes) {
    const n = parseBillingDocumentSuffix(row.creditNoteNumber);
    if (n !== null) maxCredit = Math.max(maxCredit, n);
  }

  await tx.$executeRaw`
    INSERT INTO "BillingSeriesSequence" ("seriesKey", "lastInvoiceNumber", "lastCreditNoteNumber", "updatedAt")
    VALUES (${seriesKey}, ${maxInvoice}, ${maxCredit}, now())
    ON CONFLICT ("seriesKey") DO UPDATE
      SET "lastInvoiceNumber" = GREATEST("BillingSeriesSequence"."lastInvoiceNumber", ${maxInvoice}),
          "lastCreditNoteNumber" = GREATEST("BillingSeriesSequence"."lastCreditNoteNumber", ${maxCredit}),
          "updatedAt" = now()`;
}

/** Prisma unique constraint (e.g. @@unique([seriesKey, invoiceNumber])). */
export function isPrismaUniqueViolation(error: unknown): boolean {
  return (
    !!error &&
    typeof error === "object" &&
    "code" in error &&
    String((error as { code: unknown }).code) === "P2002"
  );
}

type BillingNumberDbClient = {
  $transaction: <T>(
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ) => Promise<T>;
};

/**
 * Run an invoice/credit-note create once; on (seriesKey, number) P2002, re-sync
 * counters from the ledger and retry exactly once.
 */
export async function withBillingNumberCollisionRetry<T>(
  client: BillingNumberDbClient,
  repairSeriesKey: (tx: Prisma.TransactionClient) => Promise<string>,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (firstError) {
    if (!isPrismaUniqueViolation(firstError)) {
      throw firstError;
    }
    await client.$transaction(async (tx) => {
      const seriesKey = await repairSeriesKey(tx);
      await repairBillingSeriesCounters(tx, seriesKey);
    });
    return await operation();
  }
}
