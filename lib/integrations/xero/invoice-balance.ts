/**
 * Reads money and dates from Xero API responses (RA-8807). Xero amounts are
 * decimal dollars; Invoice amounts are integer cents.
 */

export function xeroDollarsToCents(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.round(value * 100)
    : null;
}

/**
 * Xero's JSON writes dates as "/Date(1511827200000+0000)/", which `new Date()`
 * cannot read; ISO text is accepted too. Null when absent or unreadable.
 */
export function parseXeroDate(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const ticks = /^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/.exec(value);
  const date = new Date(ticks ? Number(ticks[1]) : value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * The invoice's totals, or null when either figure is missing. A missing
 * AmountDue must never be read as 0: that would settle a part-paid invoice.
 */
export function readXeroInvoiceBalance(
  xeroInvoice: { AmountPaid?: unknown; AmountDue?: unknown } | null | undefined,
): { totalPaidCents: number; amountDueCents: number } | null {
  const totalPaidCents = xeroDollarsToCents(xeroInvoice?.AmountPaid);
  const amountDueCents = xeroDollarsToCents(xeroInvoice?.AmountDue);
  return totalPaidCents === null || amountDueCents === null
    ? null
    : { totalPaidCents, amountDueCents };
}
