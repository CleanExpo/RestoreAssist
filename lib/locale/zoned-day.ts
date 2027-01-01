import { DEFAULT_ORGANIZATION_TIMEZONE, isSupportedCountry, isTimezoneForCountry } from "./organization-locale";

/** The day a moment falls on where the business is, as that day's first moment in UTC. */
export function zonedDay(
  at: Date,
  business: { country: string; timezone: string | null } | null | undefined,
): Date {
  const country = isSupportedCountry(business?.country) ? business.country : "AU";
  const timeZone = isTimezoneForCountry(country, business?.timezone)
    ? business.timezone
    : DEFAULT_ORGANIZATION_TIMEZONE[country];
  // en-CA writes a date as 2026-12-31.
  return new Date(`${at.toLocaleDateString("en-CA", { timeZone })}T00:00:00Z`);
}
