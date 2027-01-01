import { businessTimeZone, zonedDay } from "@/lib/locale/zoned-day";
import { hasTimedDay, onBusinessDays } from "@/lib/invoices/written-day";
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

/** Where the business keeps its days, and the currency it bills in. */
export async function billingPlace(
  userId: string,
): Promise<{ timeZone: string; currency: "AUD" | "NZD" }> {
  const business = await businessOf(userId);
  return {
    timeZone: businessTimeZone(business),
    currency: business?.country === "NZ" ? "NZD" : "AUD",
  };
}

/** The time zone the business keeps its days in. */
export async function billingTimeZone(userId: string): Promise<string> {
  return businessTimeZone(await businessOf(userId));
}

/**
 * Invoices or payments with their dates as the business's days. Only an older
 * date, kept with a time, needs its time zone looked up.
 */
export async function inBusinessDays<T extends object>(userId: string, rows: T[]): Promise<T[]> {
  if (!rows.some(hasTimedDay)) return rows;
  const timeZone = await billingTimeZone(userId);
  return rows.map((row) => onBusinessDays(row, timeZone));
}

/** A day so many days later. Both are kept as their first moment in UTC. */
export function daysLater(day: Date, days: number): Date {
  return new Date(day.getTime() + days * 86_400_000);
}
