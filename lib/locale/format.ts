/**
 * RA-1120: Locale and currency helpers for AU/NZ multi-tenant support.
 *
 * Usage:
 *   import { formatMoney, formatDate } from "@/lib/locale/format";
 *   formatMoney(15000, org.country) // "$150.00" (AU) or "NZ$150.00" (NZ)
 */

import {
  DEFAULT_ORGANIZATION_TIMEZONE,
  isTimezoneForCountry,
} from "./organization-locale";

export type Country = "AU" | "NZ";

export function getLocale(country: Country): string {
  return country === "NZ" ? "en-NZ" : "en-AU";
}

export function getCurrency(country: Country): "AUD" | "NZD" {
  return country === "NZ" ? "NZD" : "AUD";
}

export function formatMoney(cents: number, country: Country): string {
  return new Intl.NumberFormat(getLocale(country), {
    style: "currency",
    currency: getCurrency(country),
  }).format(cents / 100);
}

export function formatDate(date: Date, country: Country): string {
  return new Intl.DateTimeFormat(getLocale(country), {
    dateStyle: "medium",
    // Date-only values represent the tenant's local calendar date. Keep the
    // result stable across server/container timezones (and avoid UTC midnight
    // rolling back to the previous day in North American runtimes).
    timeZone: country === "NZ" ? "Pacific/Auckland" : "Australia/Sydney",
  }).format(date);
}

const PLAIN_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The time zone to print a stored date in. A day chosen without a time is kept
 * as its first moment in UTC and is that day everywhere. Anything else is a
 * moment, whose day is the one it was where the business is. Give the business's
 * time zone: without one that fits, it is Sydney.
 */
export function zoneOfDate(value: Date | string | number, timezone?: string | null): string {
  const at = new Date(value).getTime();
  return at % 86_400_000 === 0 ? "UTC" : zoneOfMoment(value, timezone);
}

/**
 * The same for a date somebody types into a report with a time, such as when the
 * inspection was. It is kept exactly as typed, so 2:30 pm is never the next day.
 * One with seconds wasn't typed: a save stamped it.
 */
export function zoneOfTyped(value: Date | string | number, timezone?: string | null): string {
  return new Date(value).getTime() % 60_000 === 0 ? "UTC" : zoneOfMoment(value, timezone);
}

/**
 * The same for something that happened at a moment, such as when a report was
 * made. Midnight in UTC is a moment like any other there: only text that is a
 * day and no time is a day.
 */
export function zoneOfMoment(value: Date | string | number, timezone?: string | null): string {
  if (typeof value === "string" && PLAIN_DATE.test(value)) return "UTC";
  return isTimezoneForCountry("AU", timezone) || isTimezoneForCountry("NZ", timezone)
    ? timezone
    : DEFAULT_ORGANIZATION_TIMEZONE.AU;
}

/**
 * A moment written the way the business reads it. The time zone is the
 * business's own, or its country's default when it has none that fits.
 */
export function formatDateTime(
  date: Date,
  country: Country,
  timezone?: string | null,
): string {
  return new Intl.DateTimeFormat(getLocale(country), {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: isTimezoneForCountry(country, timezone)
      ? timezone
      : DEFAULT_ORGANIZATION_TIMEZONE[country],
  }).format(date);
}
