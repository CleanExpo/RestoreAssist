import { zonedWallClockToInstant } from "@/lib/calendar/zoned-time";
import { DEFAULT_ORGANIZATION_TIMEZONE, isSupportedCountry, isTimezoneForCountry } from "./organization-locale";

export type BusinessPlace = { country: string; timezone: string | null } | null | undefined;

/** The time zone a business keeps its days in. */
export function businessTimeZone(business: BusinessPlace): string {
  const country = isSupportedCountry(business?.country) ? business.country : "AU";
  return isTimezoneForCountry(country, business?.timezone)
    ? business.timezone
    : DEFAULT_ORGANIZATION_TIMEZONE[country];
}

/** The day a moment falls on in a time zone, such as 2026-12-31. */
export function dayIn(at: Date, timeZone: string): string {
  // en-CA writes a date as 2026-12-31.
  return at.toLocaleDateString("en-CA", { timeZone });
}

/** The day a moment falls on where the business is, as that day's first moment in UTC. */
export function zonedDay(at: Date, business: BusinessPlace): Date {
  return new Date(`${dayIn(at, businessTimeZone(business))}T00:00:00Z`);
}

/** The month a moment falls in where the business is, from its start to the next one's. */
export function monthAt(at: Date, timeZone: string): { gte: Date; lt: Date } {
  const [year, month] = dayIn(at, timeZone).split("-").map(Number);
  const start = (ahead: number) =>
    startOfDayIn(new Date(Date.UTC(year, month - 1 + ahead, 1)).toISOString().slice(0, 10), timeZone);
  return { gte: start(0), lt: start(1) };
}

/**
 * The moment a day begins in a time zone ahead of UTC, as the business's all
 * are. A date kept as its day alone, at midnight UTC, falls after it too.
 */
export function startOfDayIn(day: string, timeZone: string): Date {
  const near = zonedWallClockToInstant(day, "00:00", timeZone);
  if (!near) return new Date(NaN);
  // On the day the clocks change it can be out by what they change by, which is
  // at most an hour, and half an hour on Lord Howe Island.
  for (const minutes of [-60, -30, 0, 30]) {
    const at = new Date(near.getTime() + minutes * 60_000);
    if (dayIn(at, timeZone) === day) return at;
  }
  return new Date(near.getTime() + 60 * 60_000);
}

/** A day on the calendar, such as 2027-02-28. */
export function isDay(text: string): boolean {
  const at = /^\d{4}-\d{2}-\d{2}$/.test(text) ? new Date(`${text}T00:00:00Z`) : null;
  return at !== null && !Number.isNaN(at.getTime()) && at.toISOString().startsWith(text);
}
