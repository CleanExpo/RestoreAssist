import type { Prisma } from "@prisma/client";
import { canonicalEmail } from "@/lib/email-identity";
import { prisma } from "@/lib/prisma";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Accepted invites from before acceptance was tied to an account, which only
 * their email address links to this person.
 *
 * The address is compared exactly: every stored invite address is canonical
 * (migration 20260825123000), and Prisma's case-insensitive match would read
 * `_` and `%` as wildcards. An invite used before the account existed belonged
 * to whoever had the address then. A day is allowed because signing up through
 * an invite stamps the two within moments of each other, in either order.
 */
function acceptedByAddress(user: { email: string; createdAt: Date }) {
  return {
    acceptedUserId: null,
    email: canonicalEmail(user.email),
    usedAt: { not: null, gte: new Date(user.createdAt.getTime() - DAY_MS) },
  };
}

/**
 * Whether the user ever accepted an invite into a business other than the one
 * they are in now (any business at all when they are in none). A role-change
 * audit row counts, because only a member can have one.
 */
export async function hasAcceptedInviteOutside(user: {
  id: string;
  email: string;
  createdAt: Date;
  organizationId: string | null;
}): Promise<boolean> {
  const invite = await prisma.userInvite.findFirst({
    where: {
      ...(user.organizationId ? { organizationId: { not: user.organizationId } } : {}),
      OR: [{ acceptedUserId: user.id, usedAt: { not: null } }, acceptedByAddress(user)],
    },
    select: { id: true },
  });
  return Boolean(invite);
}

/**
 * Ties those older invites to the account for good. Call it in the same
 * transaction as, and before, any change to an account's email: afterwards
 * nothing links the person to the business they joined (RA-9291).
 */
export async function linkAcceptedInvites(
  tx: Prisma.TransactionClient,
  where: Prisma.UserWhereInput,
): Promise<void> {
  const users = await tx.user.findMany({
    where,
    select: { id: true, email: true, createdAt: true },
  });
  for (const user of users) {
    await tx.userInvite.updateMany({
      where: acceptedByAddress(user),
      data: { acceptedUserId: user.id },
    });
  }
}
