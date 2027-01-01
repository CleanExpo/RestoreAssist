import { businessTimeZone, zonedDay } from "@/lib/locale/zoned-day";
import { prisma } from "@/lib/prisma";

async function businessOf(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { organization: { select: { country: true, timezone: true } } },
  });
  return user?.organization;
}

/** Today where the business is, as an invoice's date is kept. */
export async function billingToday(userId: string, now = new Date()): Promise<Date> {
  return zonedDay(now, await businessOf(userId));
}

/** The time zone the business keeps its days in. */
export async function billingTimeZone(userId: string): Promise<string> {
  return businessTimeZone(await businessOf(userId));
}

/** A day so many days later. Both are kept as their first moment in UTC. */
export function daysLater(day: Date, days: number): Date {
  return new Date(day.getTime() + days * 86_400_000);
}
