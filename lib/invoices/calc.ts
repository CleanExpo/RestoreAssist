/**
 * Single source of truth for invoice financial totals.
 *
 * This MUST mirror the server-side computation in
 * `app/api/invoices/route.ts` (POST) and `app/api/invoices/[id]/route.ts`
 * (PUT) exactly, so that the total a user approves on the create/edit
 * preview equals the total that gets persisted.
 *
 * RA-invoice-preview-correctness: the previous client previews hardcoded
 * `gst = round(subtotal * 0.1)` over the whole base, ignoring per-line
 * `gstRate` and applying a different rounding order than the server. That
 * could make the approved preview total diverge from the saved invoice
 * (e.g. a GST-free line item, or per-item rounding with many lines).
 *
 * AU/NZ GST note: the server intentionally charges GST on shipping/freight
 * using the tenant rate, which is generally correct for a
 * taxable supply. We do NOT change that tax treatment here — we only align
 * the preview to whatever the server already does.
 *
 * All money is in integer cents. Inputs match the API request shape:
 *   - lineItems[].unitPrice : cents (integer)
 *   - lineItems[].quantity  : number (may be fractional)
 *   - lineItems[].gstRate   : percent; defaults to the tenant rate
 *   - discountAmount        : cents (integer) — fixed-amount discount
 *   - discountPercentage    : percent (number)
 *   - shippingAmount        : cents (integer)
 */
import Decimal from "decimal.js";

/**
 * A line's ex-GST amount in cents: quantity × unit price (cents), rounded
 * HALF_UP in decimal. `Math.round(quantity * unitPrice)` rounds in binary
 * floating point and drops a cent on about 1 in 500 fractional-quantity
 * lines: 0.69 hr × 2250c is 1552.4999… in a double, so it billed $15.52
 * instead of $15.53 (RA-7705). Every invoice writer must use this.
 */
export function lineSubtotalCents(
  quantity: number,
  unitPriceCents: number,
): number {
  return new Decimal(quantity)
    .mul(unitPriceCents)
    .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
    .toNumber();
}

/** GST on an amount in cents, worked out in decimal. A half cent rounds up. */
export function gstCents(amountCents: number, ratePercent: number): number {
  return shareCents(amountCents, ratePercent, 100);
}

/**
 * amount × part ÷ whole in cents, in decimal. $1.65 × 1155 ÷ 1650 is $1.155; a
 * double holds that as slightly less and so rounded it down.
 */
export function shareCents(
  amountCents: number,
  part: number,
  whole: number,
): number {
  return new Decimal(amountCents)
    .mul(part)
    .div(whole)
    .toDecimalPlaces(0, Decimal.ROUND_HALF_CEIL)
    .toNumber();
}

/**
 * One line's ex-GST, GST and inc-GST amounts in cents, by the invoice rule:
 * round the line to cents first, then take GST on the rounded line. Credit
 * notes and recurring templates use this so they agree with invoices.
 */
export function lineAmountsCents(
  quantity: number,
  unitPriceCents: number,
  gstRatePercent: number,
): { subtotal: number; gstAmount: number; total: number } {
  const subtotal = lineSubtotalCents(quantity, unitPriceCents);
  const gstAmount = gstCents(subtotal, gstRatePercent);
  return { subtotal, gstAmount, total: subtotal + gstAmount };
}

/**
 * Dollars → integer cents, HALF_UP in decimal (1.005 → 101, not 100).
 * Rounds exactly the number it is given (its shortest round-trip decimal):
 * 65.00499999999999 is below half a cent, so it is 6500c. No denoising here;
 * a caller that knows its input is a float product must handle that itself.
 */
export function dollarsToCents(dollars: number): number {
  return new Decimal(String(Number(dollars)))
    .mul(100)
    .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
    .toNumber();
}

export interface InvoiceCalcLineItem {
  quantity: number | string;
  unitPrice: number | string; // cents
  gstRate?: number | null;
}

export interface InvoiceCalcInput {
  lineItems: InvoiceCalcLineItem[];
  discountAmount?: number | null; // cents
  discountPercentage?: number | null; // percent
  shippingAmount?: number | null; // cents
  /**
   * Authoritative jurisdiction rate (10 AU / 15 NZ).
   *
   * Required, and deliberately so. It was optional with a `= 10` default,
   * which meant every caller that forgot it silently computed Australian GST:
   * shipping on a New Zealand variation was taxed at 10% instead of 15%. All
   * three callers had in fact forgotten it. A default here cannot be right —
   * the value belongs to the tenant or to the document's own currency, never
   * to this function — so the type now forces the caller to say.
   *
   * Resolve it from `getGstTreatment(country).ratePercent` for a new document,
   * or `getGstTreatmentForCurrency(doc.currency).ratePercent` for an existing
   * one, whose currency is immutable. See CLAUDE.md, "Single sources of truth".
   */
  defaultGstRatePercent: number;
}

export interface InvoiceCalcResult {
  subtotalExGST: number; // cents
  gstAmount: number; // cents
  totalIncGST: number; // cents
}

/**
 * A percentage discount in cents, HALF_UP in decimal: 29% of $114.50 is $33.205,
 * which a double holds as slightly less and so rounded down to $33.20.
 */
export function percentageDiscountCents(
  subtotalCents: number,
  percentage: number,
): number {
  return shareCents(subtotalCents, percentage, 100);
}

/**
 * The discount in cents to print on an invoice. A percentage is saved without
 * its amount, so work it out from what the lines add up to before it.
 */
export function shownDiscountCents(invoice: {
  subtotalExGST: number;
  discountAmount?: number | null;
  discountPercentage?: number | null;
  shippingAmount?: number | null;
  lineItems: { subtotal: number }[];
}): number {
  if (invoice.discountAmount) return invoice.discountAmount;
  if (!invoice.discountPercentage) return 0;
  const lines = invoice.lineItems.reduce((sum, line) => sum + line.subtotal, 0);
  return Math.max(
    0,
    lines - (invoice.subtotalExGST - (invoice.shippingAmount ?? 0)),
  );
}

/**
 * Take the discount off, then add shipping, for lines already added up.
 *
 * The per-item-weighted GST total is scaled to the discounted base (not a flat
 * `subtotal * 0.1`, which would override mixed per-item rates). A fixed amount
 * wins over a percentage. Shipping is taxed at the document's own rate.
 */
export function applyInvoiceAdjustments(
  lines: { subtotalExGST: number; gstAmount: number },
  adjustments: Pick<
    InvoiceCalcInput,
    "discountAmount" | "discountPercentage" | "shippingAmount"
  >,
  defaultGstRatePercent: number,
): InvoiceCalcResult {
  const { discountAmount, discountPercentage, shippingAmount } = adjustments;
  let { subtotalExGST, gstAmount } = lines;

  const preDiscountSubtotal = subtotalExGST;
  const discount =
    discountAmount ||
    (discountPercentage
      ? percentageDiscountCents(subtotalExGST, discountPercentage)
      : 0);
  if (discount) {
    subtotalExGST -= discount;
    gstAmount =
      preDiscountSubtotal > 0
        ? shareCents(gstAmount, subtotalExGST, preDiscountSubtotal)
        : 0;
  }

  if (shippingAmount) {
    subtotalExGST += shippingAmount;
    gstAmount += gstCents(shippingAmount, defaultGstRatePercent);
  }

  return { subtotalExGST, gstAmount, totalIncGST: subtotalExGST + gstAmount };
}

/**
 * Compute invoice totals identically to the create/update API routes.
 *
 * Mirrors, line-for-line, the server algorithm:
 *  (every "round" is in decimal, a half cent up)
 *  1. per-item: subtotal = round(qty * unitPrice); itemGst = round(subtotal * gstRate/100)
 *  2. discount (amount OR percentage): subtract from subtotal, then scale the
 *     weighted gstAmount proportionally — gstAmount = round(gstAmount *
 *     (discountedSubtotal / preDiscountSubtotal))  [preserves per-item rates]
 *  3. shipping: subtotalExGST += shipping; GST uses defaultGstRatePercent
 *  4. totalIncGST = subtotalExGST + gstAmount
 */
export function calculateInvoiceTotals(
  input: InvoiceCalcInput,
): InvoiceCalcResult {
  const {
    lineItems,
    discountAmount,
    discountPercentage,
    shippingAmount,
    defaultGstRatePercent,
  } = input;

  let subtotalExGST = 0;
  let gstAmount = 0;

  for (const item of lineItems) {
    const quantity =
      typeof item.quantity === "string"
        ? parseFloat(item.quantity)
        : item.quantity;
    const unitPrice =
      typeof item.unitPrice === "string"
        ? parseInt(item.unitPrice, 10)
        : item.unitPrice;
    if (!Number.isFinite(quantity) || !Number.isFinite(unitPrice)) continue;

    const subtotal = lineSubtotalCents(quantity, unitPrice);
    const gstRate = item.gstRate ?? defaultGstRatePercent;
    const itemGst = gstCents(subtotal, gstRate);

    subtotalExGST += subtotal;
    gstAmount += itemGst;
  }

  return applyInvoiceAdjustments(
    { subtotalExGST, gstAmount },
    { discountAmount, discountPercentage, shippingAmount },
    defaultGstRatePercent,
  );
}

/**
 * Format the current LOCAL calendar date as `YYYY-MM-DD` for use as the
 * default value of an `<input type="date">`.
 *
 * RA-invoice-preview-correctness: `new Date().toISOString().slice(0,10)`
 * formats in UTC, so an AEST/AEDT-evening user gets TOMORROW's date by
 * default (and SSR/client can disagree across the UTC-midnight boundary).
 * This uses the local timezone's calendar fields instead.
 */
export function toLocalDateInputValue(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/**
 * Add `days` whole days to a date and return the LOCAL `YYYY-MM-DD` string.
 * Used to derive a default due date from the invoice date without UTC drift.
 */
export function addDaysLocalDateInputValue(
  startDate: Date,
  days: number,
): string {
  const d = new Date(startDate);
  d.setDate(d.getDate() + days);
  return toLocalDateInputValue(d);
}
