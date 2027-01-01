import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { ownLeftWindow } from "@/lib/auth/assert-tenancy";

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
): Promise<{
  userId: string;
  NOT?: { createdAt: { gte: Date; lt: Date } };
}> {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { email: true, organizationLeftAt: true, organizationLeftId: true },
  });
  const left = user ? await ownLeftWindow(userId, user, db) : undefined;
  if (!left) return { userId };
  return { userId, NOT: { createdAt: { gte: left.from, lt: left.until } } };
}

/** How many people are read at a time. */
const JOINED_PAGE = 500;

/**
 * What the people in a business made for another business before joining it.
 * That work stays with the business it was made for, so a list of everything a
 * business's people made leaves it out: `NOT: await madeElsewhere(id)`.
 *
 * Given the transaction the list itself is read in, it answers for the same
 * people as the list.
 */
export async function madeElsewhere(
  organizationId: string,
  db: Pick<Prisma.TransactionClient, "user"> = prisma,
): Promise<Array<{ userId: string; createdAt: { gte: Date; lt: Date } }>> {
  const windows: Array<{ userId: string; createdAt: { gte: Date; lt: Date } }> = [];
  for (let after: string | undefined; ; ) {
    const joined = await db.user.findMany({
      where: {
        organizationId,
        organizationLeftAt: { not: null },
        NOT: { organizationLeftId: organizationId },
      },
      select: { id: true, email: true, organizationLeftAt: true, organizationLeftId: true },
      orderBy: { id: "asc" },
      take: JOINED_PAGE,
      ...(after ? { cursor: { id: after }, skip: 1 } : {}),
    });
    await Promise.all(
      joined.map(async (user) => {
        const left = await ownLeftWindow(user.id, user);
        if (left) windows.push({ userId: user.id, createdAt: { gte: left.from, lt: left.until } });
      }),
    );
    if (joined.length < JOINED_PAGE) return windows;
    after = joined.at(-1)?.id;
  }
}

/** `ownRecords` for a record already loaded: is it still the caller's own? */
export async function ownsRecord(
  userId: string,
  record: { userId: string; createdAt: Date },
): Promise<boolean> {
  if (record.userId !== userId) return false;
  const { NOT } = await ownRecords(userId);
  return (
    !NOT ||
    record.createdAt < NOT.createdAt.gte ||
    record.createdAt >= NOT.createdAt.lt
  );
}
