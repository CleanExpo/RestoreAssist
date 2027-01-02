import { prisma } from "@/lib/prisma";
import { isTrialSeatLocked } from "@/lib/billing/technician-seats";

/**
 * Whether this person is a technician who can't work until their seat is paid for,
 * read now. For proxy.ts, when the session could not say. Throws if it can't be read.
 */
export async function isSeatLockedFor(userId: string): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { role: true, organizationId: true },
  });
  if (user?.role !== "USER" || !user.organizationId) return false;
  return isTrialSeatLocked(prisma, user.organizationId);
}
