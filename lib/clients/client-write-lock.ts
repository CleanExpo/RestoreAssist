import type { Prisma } from "@prisma/client";

/**
 * One owner's client emails are checked and saved one at a time. The unique
 * index is case-sensitive, so without this two screens saving at once can both
 * see "no such email" and leave the same person twice. Take it before the
 * check, in the same transaction as the save.
 */
export async function lockClientWrites(
  tx: Pick<Prisma.TransactionClient, "$executeRaw">,
  userId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`client-match:${userId}`}))`;
}
