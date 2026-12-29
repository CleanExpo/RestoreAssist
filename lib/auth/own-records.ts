import { prisma } from "@/lib/prisma";
import { ownLeftWindow } from "@/lib/auth/assert-tenancy";
import { Prisma } from "@prisma/client";

export interface OwnRecords {
  userId: string;
  NOT?: { createdAt: { gte: Date; lt: Date } };
}

/**
 * The caller's own records, for a query that must stay on the creator: spread
 * it where `userId` alone would stand, `where: { id, ...(await ownRecords(userId)) }`.
 *
 * `{ userId }` by itself is not ownership. A removed team member keeps their
 * login and is still the creator of the jobs, reports and clients they made for
 * the business, so it let them open, change and delete those records. This
 * leaves out what was made while they belonged. For anyone who never left a
 * business it is exactly `{ userId }`.
 *
 * Inside a transaction, pass its client. Without it the lookup asks the pool
 * for a second connection while the transaction holds one, and a few saves at
 * once can then wait on each other until they time out.
 */
export async function ownRecords(
  userId: string,
  db: Prisma.TransactionClient = prisma,
): Promise<OwnRecords> {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { email: true, organizationLeftAt: true, organizationLeftId: true },
  });
  const left = user ? await ownLeftWindow(userId, user, db) : undefined;
  if (!left) return { userId };
  return { userId, NOT: { createdAt: { gte: left.from, lt: left.until } } };
}

/** `ownRecords` for a record already loaded: is it still the caller's own? */
export async function ownsRecord(
  userId: string,
  record: { userId: string; createdAt: Date },
  db: Prisma.TransactionClient = prisma,
): Promise<boolean> {
  if (record.userId !== userId) return false;
  return isOwnRecord(await ownRecords(userId, db), record);
}

/** The same answer from an `ownRecords` result already in hand, for a loop. */
export function isOwnRecord(
  own: OwnRecords,
  record: { userId: string; createdAt: Date },
): boolean {
  return (
    record.userId === own.userId &&
    (!own.NOT ||
      record.createdAt < own.NOT.createdAt.gte ||
      record.createdAt >= own.NOT.createdAt.lt)
  );
}

/** `ownRecords` as a condition for a raw query on a table with these columns. */
export async function ownRecordsSql(userId: string): Promise<Prisma.Sql> {
  const { NOT } = await ownRecords(userId);
  if (!NOT) return Prisma.sql`"userId" = ${userId}`;
  const from = NOT.createdAt.gte.toISOString();
  const until = NOT.createdAt.lt.toISOString();
  return Prisma.sql`"userId" = ${userId}
    AND NOT ("createdAt" >= ${from}::timestamp AND "createdAt" < ${until}::timestamp)`;
}
