/**
 * RA-7650 — an invoice generated from an approved estimate shows any gap
 * between the approved total and its own lines as one visible line, so the
 * printed figures add up and accounting sync receives them.
 *
 * The line carries GST at the job's rate, as a price adjustment does
 * (lib/gst-treatment-rules.ts, RA-870): GST stays the same share of what the
 * customer pays. It is the one invoice line that may be negative (a total
 * rounded down, or an older estimate saved short of its own lines).
 */
export const ROUNDING_LINE_CATEGORY = "Rounding";

/** Split a GST-inclusive difference in cents into the line's amounts. */
export function roundingLineAmounts(
  differenceIncGstCents: number,
  gstRatePercent: number,
): { subtotal: number; gstAmount: number; total: number } {
  const sign = Math.sign(differenceIncGstCents);
  const magnitude = Math.abs(differenceIncGstCents);
  const subtotal = sign * Math.round(magnitude / (1 + gstRatePercent / 100));
  return {
    subtotal,
    gstAmount: differenceIncGstCents - subtotal,
    total: differenceIncGstCents,
  };
}
