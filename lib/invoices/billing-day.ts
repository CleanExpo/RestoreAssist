import { zonedDay } from "@/lib/locale/zoned-day";
import { prisma } from "@/lib/prisma";

/** Today where the business is, as an invoice's date is kept. */
export async function billingToday(userId: string, now = new Date()): Promise<Date> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { organization: { select: { country: true, timezone: true } } },
  });
  return zonedDay(now, user?.organization);
}
