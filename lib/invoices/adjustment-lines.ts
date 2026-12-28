/**
 * An invoice's discount and shipping as lines of their own, for the accounting
 * systems, which add up lines and know nothing of our invoice-level fields.
 *
 * A discount comes off taxed and GST-free lines alike, so it is split between
 * them. Its GST is whatever is left between the lines, the shipping and the
 * invoice, so the lines add up to the invoice to the cent.
 */
import { gstCents, shareCents, shownDiscountCents } from "./calc";

interface Line {
  subtotal: number;
  gstRate: number;
  gstAmount: number;
}

export interface AdjustmentLine extends Line {
  description: string;
  category: null;
  quantity: 1;
  unitPrice: number;
  total: number;
}

interface AdjustedInvoice {
  subtotalExGST: number;
  gstAmount: number;
  discountAmount?: number | null;
  discountPercentage?: number | null;
  shippingAmount?: number | null;
  lineItems: Line[];
}

const adjustmentLine = (
  description: string,
  subtotal: number,
  gstRate: number,
  gstAmount: number,
): AdjustmentLine => ({
  description,
  category: null,
  quantity: 1,
  unitPrice: subtotal,
  subtotal,
  gstRate,
  gstAmount,
  total: subtotal + gstAmount,
});

export function invoiceAdjustmentLines(
  invoice: AdjustedInvoice,
  gstRatePercent: number,
): { discount: AdjustmentLine[]; shipping: AdjustmentLine | null } {
  const shippingCents = invoice.shippingAmount ?? 0;
  const shipping =
    shippingCents > 0
      ? adjustmentLine(
          "Shipping & Delivery",
          shippingCents,
          gstRatePercent,
          gstCents(shippingCents, gstRatePercent),
        )
      : null;

  const discountCents = shownDiscountCents(invoice);
  if (discountCents <= 0) return { discount: [], shipping };

  const byRate = new Map<number, { subtotal: number; gst: number }>();
  for (const { gstRate, subtotal, gstAmount } of invoice.lineItems) {
    const group = byRate.get(gstRate) ?? { subtotal: 0, gst: 0 };
    group.subtotal += subtotal;
    group.gst += gstAmount;
    byRate.set(gstRate, group);
  }
  const groups = [...byRate].sort(([a], [b]) => b - a);
  const linesSubtotal = groups.reduce((sum, [, g]) => sum + g.subtotal, 0);
  const linesGst = groups.reduce((sum, [, g]) => sum + g.gst, 0);
  const discountGst =
    linesGst + (shipping?.gstAmount ?? 0) - invoice.gstAmount;

  // Each share is the rounded running total less what is already shared out, so
  // the shares add up exactly.
  let subtotalSoFar = 0;
  let gstSoFar = 0;
  let shared = 0;
  let gstShared = 0;
  const discount: AdjustmentLine[] = [];
  for (const [gstRate, group] of groups) {
    subtotalSoFar += group.subtotal;
    gstSoFar += group.gst;
    const share =
      (linesSubtotal > 0
        ? shareCents(discountCents, subtotalSoFar, linesSubtotal)
        : 0) - shared;
    const gstShare =
      (linesGst > 0 ? shareCents(discountGst, gstSoFar, linesGst) : 0) -
      gstShared;
    shared += share;
    gstShared += gstShare;
    if (share !== 0 || gstShare !== 0) {
      discount.push(adjustmentLine("Discount", -share, gstRate, -gstShare));
    }
  }
  return { discount, shipping };
}
