import { dayIn, isDay, startOfDayIn } from "@/lib/locale/zoned-day";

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

/**
 * The day an invoice date stands for where the business is, kept the way a day
 * is now: its first moment in UTC. An older one was kept with a time.
 */
export function dayKept(value: Date, timeZone: string): Date {
  return value.getTime() % 86_400_000 === 0 ? value : new Date(`${dayIn(value, timeZone)}T00:00:00Z`);
}

const DAYS = ["invoiceDate", "dueDate", "paidDate", "paymentDate"] as const;

/** True when a date on it, or on a payment of it, was kept with a time. */
export function hasTimedDay(row: object): boolean {
  const { payments, ...fields } = row as Record<string, unknown>;
  return (
    DAYS.some((field) => {
      const value = fields[field];
      return value instanceof Date && value.getTime() % 86_400_000 !== 0;
    }) ||
    (Array.isArray(payments) && payments.some(hasTimedDay))
  );
}

/**
 * An invoice or a payment with its dates as the business's days, and its
 * payments' too, so that every screen, PDF and email gives the same ones.
 */
export function onBusinessDays<T extends object>(row: T, timeZone: string): T {
  const given = { ...row } as T & Record<string, unknown>;
  for (const field of DAYS) {
    const value = (row as Record<string, unknown>)[field];
    if (value instanceof Date) Object.assign(given, { [field]: dayKept(value, timeZone) });
  }
  const { payments } = row as { payments?: unknown };
  if (Array.isArray(payments)) {
    Object.assign(given, { payments: payments.map((payment) => onBusinessDays(payment, timeZone)) });
  }
  return given;
}

/** A moment written out in full, with its time zone, such as 2027-01-31T09:30:00Z. */
const MOMENT = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * From one day to another where the business is, both included, whether the
 * date was kept as a day or as a moment. Null when one of them isn't on the
 * calendar, or the last comes before the first.
 */
export function betweenDays(
  from: string | null,
  to: string | null,
  timeZone: string,
): { gte?: Date; lt?: Date; lte?: Date } | null {
  const range: { gte?: Date; lt?: Date; lte?: Date } = {};
  const isMoment = (text: string) => isDay(MOMENT.exec(text)?.[1] ?? "");
  if (from) {
    if (!isDay(from) && !isMoment(from)) return null;
    range.gte = isDay(from) ? startOfDayIn(from, timeZone) : new Date(from);
  }
  if (to && isDay(to)) {
    const next = new Date(new Date(`${to}T00:00:00Z`).getTime() + 86_400_000);
    range.lt = startOfDayIn(next.toISOString().slice(0, 10), timeZone);
  } else if (to) {
    if (!isMoment(to)) return null;
    range.lte = new Date(to);
  }
  const { gte, lt, lte } = range;
  if ([gte, lt, lte].some((at) => at && Number.isNaN(at.getTime()))) return null;
  if (gte && ((lt && lt <= gte) || (lte && lte < gte))) return null;
  return range;
}
