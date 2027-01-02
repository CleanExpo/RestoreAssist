import { prisma } from "@/lib/prisma";
import { AccountChanged } from "./billing-period";

/**
 * For an answer that writes nothing, such as "no plan found" or "not running":
 * it goes by what Stripe said, so it holds only while the account is the one
 * read before Stripe was asked. Throws AccountChanged when it isn't.
 */
export async function mustBeAsRead(userId: string, before: { updatedAt: Date }): Promise<void> {
  const now = await prisma.user.findUnique({ where: { id: userId }, select: { updatedAt: true } });
  if (now?.updatedAt?.getTime() !== before.updatedAt?.getTime()) throw new AccountChanged(userId);
}
