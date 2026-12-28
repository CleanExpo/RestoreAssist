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
  category?: string | null;
}

export interface AdjustmentLine extends Line {
  description: string;
  category: null;
  /** The tax type of the lines a discount comes off, when asked for. */
  taxType?: string;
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
  taxTypeOf?: (line: Line) => string,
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

  // Lines taxed the same way share one discount line, taxed that way too.
  const byTax = new Map<
    string,
    { gstRate: number; taxType?: string; subtotal: number; gst: number }
  >();
  for (const line of invoice.lineItems) {
    const { gstRate } = line;
    const taxType = taxTypeOf?.(line);
    const key = `${gstRate}:${taxType ?? ""}`;
    const group = byTax.get(key) ?? { gstRate, taxType, subtotal: 0, gst: 0 };
    group.subtotal += line.subtotal;
    group.gst += line.gstAmount;
    byTax.set(key, group);
  }
  const groups = [...byTax.values()].sort((a, b) => b.gstRate - a.gstRate);
  const linesSubtotal = groups.reduce((sum, g) => sum + g.subtotal, 0);
  const linesGst = groups.reduce((sum, g) => sum + g.gst, 0);
  const discountGst =
    linesGst + (shipping?.gstAmount ?? 0) - invoice.gstAmount;

  // Each share is the rounded running total less what is already shared out, so
  // the shares add up exactly.
  let subtotalSoFar = 0;
  let gstSoFar = 0;
  let shared = 0;
  let gstShared = 0;
  const discount: AdjustmentLine[] = [];
  for (const group of groups) {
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
      discount.push({
        ...adjustmentLine("Discount", -share, group.gstRate, -gstShare),
        ...(group.taxType ? { taxType: group.taxType } : {}),
      });
    }
  }
  return { discount, shipping };
}
