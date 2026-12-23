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
