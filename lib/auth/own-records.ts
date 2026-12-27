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
 */
export async function ownRecords(userId: string): Promise<{
  userId: string;
  NOT?: { createdAt: { gte: Date; lt: Date } };
}> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { email: true, organizationLeftAt: true, organizationLeftId: true },
  });
  const left = user ? await ownLeftWindow(userId, user) : undefined;
  if (!left) return { userId };
  return { userId, NOT: { createdAt: { gte: left.from, lt: left.until } } };
}

/** Bounds the people one filter can carry. */
const MAX_JOINED = 500;

/**
 * What the people in a business made for another business before joining it.
 * That work stays with the business it was made for, so a list of everything a
 * business's people made leaves it out: `NOT: await madeElsewhere(id)`.
 */
export async function madeElsewhere(
  organizationId: string,
): Promise<Array<{ userId: string; createdAt: { gte: Date; lt: Date } }>> {
  const joined = await prisma.user.findMany({
    where: {
      organizationId,
      organizationLeftAt: { not: null },
      NOT: { organizationLeftId: organizationId },
    },
    select: { id: true, email: true, organizationLeftAt: true, organizationLeftId: true },
    take: MAX_JOINED,
  });
  // Part of the list would let the rest through.
  if (joined.length === MAX_JOINED) throw new Error("Too many people to check");
  const windows = await Promise.all(
    joined.map(async (user) => {
      const left = await ownLeftWindow(user.id, user);
      return left ? [{ userId: user.id, createdAt: { gte: left.from, lt: left.until } }] : [];
    }),
  );
  return windows.flat();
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
