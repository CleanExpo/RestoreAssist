/**
 * RA-7650 — an invoice generated from an approved estimate shows any gap
 * between the approved total and its own lines as visible lines, so the
 * printed figures add up and accounting sync receives them.
 *
 * The line carries GST at the job's rate, as a price adjustment does
 * (lib/gst-treatment-rules.ts, RA-870). Its GST is worked out by the invoice's
 * own line rule, so saving a draft unchanged cannot move the total. That rule
 * cannot produce every cent (at 10%, no line comes to 5c), so the odd cent is
 * a second line without GST. These are the only invoice lines that may be
 * negative (a total rounded down, or an estimate saved short of its lines).
 */
import { lineAmountsCents } from "./calc";

export const ROUNDING_LINE_CATEGORY = "Rounding";

export interface RoundingLine {
  unitPrice: number;
  gstRate: number;
  subtotal: number;
  gstAmount: number;
  total: number;
}

const line = (unitPrice: number, gstRate: number): RoundingLine => ({
  unitPrice,
  gstRate,
  ...lineAmountsCents(1, unitPrice, gstRate),
});

/** The lines whose totals add up to a GST-inclusive difference in cents. */
export function roundingLines(
  differenceIncGstCents: number,
  gstRatePercent: number,
): RoundingLine[] {
  if (differenceIncGstCents === 0) return [];
  const nearest = Math.round(
    differenceIncGstCents / (1 + gstRatePercent / 100),
  );
  for (const exGst of [nearest, nearest - 1, nearest + 1]) {
    const candidate = line(exGst, gstRatePercent);
    if (candidate.total === differenceIncGstCents) return [candidate];
  }
  const main = line(nearest, gstRatePercent);
  return [main, line(differenceIncGstCents - main.total, 0)];
}
