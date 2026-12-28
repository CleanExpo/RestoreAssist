/**
 * The day of drying a calendar day is, counting from Day 1. Both are
 * YYYY-MM-DD where the business works, so days without a visit still count and
 * every view gives one visit the same number.
 */
export const dryingDayNumber = (date: string, startDate: string): number =>
  Math.round((Date.parse(date) - Date.parse(startDate)) / 86_400_000) + 1;
