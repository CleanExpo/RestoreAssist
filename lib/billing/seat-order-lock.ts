import { Prisma, type PrismaClient } from "@prisma/client";

/** Longer than Stripe's own request timeout, so the lock outlives the charge. */
const SEAT_ORDER_LOCK_MS = 120_000;

/**
 * Runs one owner's seat order at a time. An order checks the seats held, then sets a
 * new total at Stripe; two at once would both pass the check, and the later total
 * would replace the one just paid for. Returns null, with nothing run, when another
 * order is already going through.
 */
export async function oneSeatOrderAtATime<T>(
  db: PrismaClient,
  ownerId: string,
  order: () => Promise<T>,
): Promise<T | null> {
  let done: { answer: T } | null = null;
  const run = async (tx: Prisma.TransactionClient) => {
    const [lock] = await tx.$queryRaw<Array<{ taken: boolean }>>`
      SELECT pg_try_advisory_xact_lock(hashtextextended(${`seat-order:${ownerId}`}, 0)) AS taken`;
    if (lock?.taken) done = { answer: await order() };
  };
  try {
    await db.$transaction(run, { maxWait: 5_000, timeout: SEAT_ORDER_LOCK_MS });
  } catch (error) {
    // The order has its answer. Losing the lock's own connection afterwards must not
    // turn a charge that went through into an error.
    if (!done) throw error;
  }
  return (done as { answer: T } | null)?.answer ?? null;
}
