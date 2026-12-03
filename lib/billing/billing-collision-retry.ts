/**
 * RA-7644 — one-shot retry when (seriesKey, number) unique constraint conflicts.
 */
import type { Prisma } from "@prisma/client";
import { repairBillingSeriesCounters } from "./invoice-number";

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