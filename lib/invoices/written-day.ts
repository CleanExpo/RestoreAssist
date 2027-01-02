/**
 * The day an invoice date was written as, for showing or editing it. One written
 * as a day is kept as that day's first moment in UTC, and west of Greenwich that
 * is still the day before. One kept with a time is a moment, shown as it falls.
 */
export function writtenDay(value: Date | string): Date;
export function writtenDay(value: Date | string | null | undefined): Date | null;
export function writtenDay(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const at = new Date(value);
  return at.getTime() % 86_400_000 === 0
    ? new Date(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate())
    : at;
}
