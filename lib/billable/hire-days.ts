/**
 * Hire days and labour hours for billing, worked out in the business's own
 * timezone (Organization.timezone), never the server's or the browser's.
 *
 * Hire days (proposed rule, for owner confirmation): the number of calendar
 * days in the business's timezone from the day a unit was placed to the day
 * it was removed, with a minimum of one. A unit placed Monday and removed
 * Wednesday is 2 days, whatever the hour; one placed and removed the same day
 * is 1 day. A unit still on site counts up to the as-at date.
 *
 * Labour (proposed rule, for owner confirmation): each visit's time on site,
 * from arrival to departure, rounded UP to the next quarter hour, per visit.
 * The day rate (weekday, Saturday or Sunday) follows the local day of arrival.
 */
import { wallClockAt } from "@/lib/calendar/zoned-time";

export const LABOUR_ROUNDING_MINUTES = 15;
/** A visit longer than this is treated as a data error and not billed. */
export const MAX_BILLABLE_VISIT_MINUTES = 24 * 60;

/** Days since 1970-01-01 for the local calendar date of an instant in a zone. */
function localDayNumber(instant: Date, timeZone: string): number {
  const w = wallClockAt(instant, timeZone);
  return Math.floor(Date.UTC(w.year, w.month - 1, w.day) / 86_400_000);
}

/**
 * Billable hire days for one unit. `removedAt` null means still on site, so
 * the count runs to `asAt`. Returns 0 only when the dates are unusable
 * (removed before placed, or placed after the as-at date).
 */
export function hireDays(
  placedAt: Date,
  removedAt: Date | null,
  asAt: Date,
  timeZone: string,
): number {
  const end = removedAt ?? asAt;
  if (end.getTime() < placedAt.getTime()) return 0;
  const days = localDayNumber(end, timeZone) - localDayNumber(placedAt, timeZone);
  return Math.max(1, days);
}

/**
 * Billable labour hours for one visit, rounded up to the quarter hour.
 * Null when the visit has no usable arrival and departure, or runs longer
 * than a day (a typo that must be fixed, not billed).
 */
export function visitLabourHours(
  arrivedAt: Date | null,
  departedAt: Date | null,
): number | null {
  if (!arrivedAt || !departedAt) return null;
  const minutes = (departedAt.getTime() - arrivedAt.getTime()) / 60_000;
  if (!(minutes > 0) || minutes > MAX_BILLABLE_VISIT_MINUTES) return null;
  const blocks = Math.ceil(minutes / LABOUR_ROUNDING_MINUTES);
  return (blocks * LABOUR_ROUNDING_MINUTES) / 60;
}

export type LabourDayType = "weekday" | "saturday" | "sunday";

/** The day type of an instant in the business's timezone. */
export function labourDayType(instant: Date, timeZone: string): LabourDayType {
  const w = wallClockAt(instant, timeZone);
  const weekday = new Date(Date.UTC(w.year, w.month - 1, w.day)).getUTCDay();
  if (weekday === 6) return "saturday";
  if (weekday === 0) return "sunday";
  return "weekday";
}
