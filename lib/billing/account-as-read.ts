import { prisma } from "@/lib/prisma";
import { AccountChanged, planAsItWas, type PlanBefore } from "./billing-period";

/**
 * For an answer that changes nothing, such as "no plan found" or "not running".
 * It goes by what Stripe said, so it holds only while the account is the one
 * read before Stripe was asked: throws AccountChanged when it isn't. The
 * account is marked as written to, so that an older answer still on its way,
 * which may say the opposite, is no longer written either.
 */
export async function mustBeAsRead(userId: string, before: PlanBefore): Promise<void> {
  const { count } = await prisma.user.updateMany({
    where: { id: userId, ...planAsItWas(before) },
    // Always later than it was, also within the same millisecond.
    data: { updatedAt: new Date(Math.max(Date.now(), before.updatedAt.getTime() + 1)) },
  });
  if (count === 0) throw new AccountChanged(userId);
}
