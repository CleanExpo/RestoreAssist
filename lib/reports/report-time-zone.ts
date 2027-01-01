import type { Prisma } from "@prisma/client";
import { ownLeftWindow } from "@/lib/auth/assert-tenancy";
import { prisma } from "@/lib/prisma";

/** What to read of a report's maker for `timeZoneReader`. */
export const MAKERS_TIME_ZONE = {
  email: true,
  organizationLeftAt: true,
  organizationLeftId: true,
  organization: { select: { timezone: true } },
} satisfies Prisma.UserSelect;

interface Made {
  userId: string;
  createdAt: Date;
  user?: {
    email?: string | null;
    organizationLeftAt?: Date | null;
    organizationLeftId?: string | null;
    organization?: { timezone?: string | null } | null;
  } | null;
}

/**
 * The time zone of the business a report was made for, or undefined when it has
 * none on record. A report stays with that business when its maker leaves, so
 * its dates do too: going by where the maker is now would print other days on
 * a report nobody has touched. Use one reader for one list: it asks about each
 * maker once.
 */
export function timeZoneReader() {
  const left = new Map<string, Promise<{ from: Date; until: Date; timezone?: string } | undefined>>();
  const formerOf = async (userId: string, user: NonNullable<Made["user"]>) => {
    const { email, organizationLeftAt, organizationLeftId } = user;
    if (!email || !organizationLeftAt || !organizationLeftId) return undefined;
    const window = await ownLeftWindow(userId, { email, organizationLeftAt, organizationLeftId });
    if (!window) return undefined;
    const business = await prisma.organization.findUnique({
      where: { id: organizationLeftId },
      select: { timezone: true },
    });
    return { ...window, timezone: business?.timezone };
  };
  return async ({ userId, createdAt, user }: Made): Promise<string | undefined> => {
    if (!user) return undefined;
    const former = left.get(userId) ?? formerOf(userId, user);
    left.set(userId, former);
    const window = await former;
    if (window && createdAt >= window.from && createdAt < window.until) return window.timezone;
    return user.organization?.timezone ?? undefined;
  };
}
