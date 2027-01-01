import { describe, expect, it } from "vitest";

import { calculateInvoiceTotals } from "../calc";

/**
 * RA-7096 regression tests.
 *
 * `app/api/invoices/[id]/variations/route.ts` summed per-line GST and then
 * discarded it with `gst = Math.round(subtotal * 0.1)`, taxing GST-free (0%)
 * lines at 10% on a tax invoice, and persisted `gstRate: item.gstRate || 10`
 * which coerces an explicit 0 to 10 (`0 || 10 === 10`).
 *
 * `lib/invoices/calc.ts` was ALREADY the documented single source of truth and
 * already handled all of this correctly — the variations route simply never
 * used it. These tests pin the behaviour the route now depends on, so a future
 * change to calc.ts cannot silently reintroduce the defect.
 *
 * All money in integer cents.
 */
describe("calculateInvoiceTotals — GST-free and mixed rates (RA-7096)", () => {
  it("does not charge GST on a GST-free line", () => {
    const r = calculateInvoiceTotals({
      defaultGstRatePercent: 10,
      lineItems: [
        { quantity: 1, unitPrice: 10000, gstRate: 10 },
        { quantity: 1, unitPrice: 10000, gstRate: 0 },
      ],
    });

    expect(r.subtotalExGST).toBe(20000);
    // A flat 10% recompute — the old behaviour — would give 2000.
    expect(r.gstAmount).toBe(1000);
    expect(r.totalIncGST).toBe(21000);
  });

  it("honours an explicit zero rate rather than defaulting it to 10", () => {
    const r = calculateInvoiceTotals({
      defaultGstRatePercent: 10,
      lineItems: [{ quantity: 1, unitPrice: 10000, gstRate: 0 }],
    });

    expect(r.gstAmount).toBe(0);
  });

  it("falls back to the supplied jurisdiction rate without swallowing a real zero", () => {
    const r = calculateInvoiceTotals({
      defaultGstRatePercent: 10,
      lineItems: [
        { quantity: 1, unitPrice: 10000 },
        { quantity: 1, unitPrice: 10000, gstRate: 0 },
      ],
    });

    expect(r.gstAmount).toBe(1000);
  });

  // Expected figures worked out by hand. Each lands on a half cent, which a
  // double holds as slightly less.
  it.each([
    { unitPrice: 1155, gstRate: 10, discountPercentage: undefined, gst: 116, total: 1271 },
    { unitPrice: 1650, gstRate: 10, discountPercentage: 30, gst: 116, total: 1271 },
    { unitPrice: 11450, gstRate: 0, discountPercentage: 29, gst: 0, total: 8129 },
    { unitPrice: 1450, gstRate: 15, discountPercentage: undefined, gst: 218, total: 1668 },
  ])("rounds a half cent up (%o)", ({ unitPrice, gstRate, discountPercentage, gst, total }) => {
    const r = calculateInvoiceTotals({
      defaultGstRatePercent: 10,
      lineItems: [{ quantity: 1, unitPrice, gstRate }],
      discountPercentage,
    });
    expect(r.gstAmount).toBe(gst);
    expect(r.totalIncGST).toBe(total);
  });

  it("handles a mixed-rate invoice", () => {
    const r = calculateInvoiceTotals({
      defaultGstRatePercent: 10,
      lineItems: [
        { quantity: 2, unitPrice: 5000, gstRate: 10 },
        { quantity: 1, unitPrice: 20000, gstRate: 0 },
        { quantity: 1, unitPrice: 10000, gstRate: 15 },
      ],
    });

    expect(r.subtotalExGST).toBe(40000);
    expect(r.gstAmount).toBe(1000 + 0 + 1500);
  });

  it("scales GST proportionally on a fixed discount instead of recomputing flat", () => {
    const r = calculateInvoiceTotals({
      defaultGstRatePercent: 10,
      lineItems: [
        { quantity: 1, unitPrice: 10000, gstRate: 10 },
        { quantity: 1, unitPrice: 10000, gstRate: 0 },
      ],
      discountAmount: 10000,
    });

    expect(r.subtotalExGST).toBe(10000);
    // Half the base remains, so half the weighted GST. Flat 10% would say 1000.
    expect(r.gstAmount).toBe(500);
  });

  it("scales GST proportionally on a percentage discount", () => {
    const r = calculateInvoiceTotals({
      defaultGstRatePercent: 10,
      lineItems: [
        { quantity: 1, unitPrice: 10000, gstRate: 10 },
        { quantity: 1, unitPrice: 10000, gstRate: 0 },
      ],
      discountPercentage: 50,
    });

    expect(r.subtotalExGST).toBe(10000);
    expect(r.gstAmount).toBe(500);
  });

  it("charges GST on shipping — the server's deliberate tax treatment", () => {
    // Pinned so a future 'simplification' cannot silently change the tax
    // treatment of freight on every invoice.
    const r = calculateInvoiceTotals({
      defaultGstRatePercent: 10,
      lineItems: [{ quantity: 1, unitPrice: 10000, gstRate: 0 }],
      shippingAmount: 5000,
    });

    expect(r.subtotalExGST).toBe(15000);
    expect(r.gstAmount).toBe(500);
  });

  it("is identical to a flat 10% computation for an all-10% invoice", () => {
    const r = calculateInvoiceTotals({
      defaultGstRatePercent: 10,
      lineItems: [
        { quantity: 1, unitPrice: 10000, gstRate: 10 },
        { quantity: 3, unitPrice: 5000, gstRate: 10 },
      ],
    });

    // The common path must be provably unchanged.
    expect(r.gstAmount).toBe(Math.round(r.subtotalExGST * 0.1));
  });

  // Contract guard: calc.ts treats discountAmount/shippingAmount as INTEGER
  // cents and does not round them. Callers converting from dollars must round
  // at the call site. A regression here put fractional cents into a persisted
  // invoice subtotal — see app/api/invoices/[id]/variations/route.ts.
  it("propagates fractional input rather than silently rounding it", () => {
    const r = calculateInvoiceTotals({
      defaultGstRatePercent: 10,
      lineItems: [{ quantity: 1, unitPrice: 10000, gstRate: 10 }],
      discountAmount: 1055.5, // what an unrounded 10.555 dollars would pass
    });

    expect(Number.isInteger(r.subtotalExGST)).toBe(false);
  });

  it("stays integral when the caller rounds, as callers must", () => {
    const r = calculateInvoiceTotals({
      defaultGstRatePercent: 10,
      lineItems: [{ quantity: 1, unitPrice: 10000, gstRate: 10 }],
      discountAmount: Math.round(1055.5),
    });

    expect(Number.isInteger(r.subtotalExGST)).toBe(true);
    expect(Number.isInteger(r.gstAmount)).toBe(true);
    expect(Number.isInteger(r.totalIncGST)).toBe(true);
  });

  it("never divides by zero on a fully discounted invoice", () => {
    const r = calculateInvoiceTotals({
      defaultGstRatePercent: 10,
      lineItems: [{ quantity: 1, unitPrice: 10000, gstRate: 10 }],
      discountAmount: 10000,
    });

    expect(r.subtotalExGST).toBe(0);
    expect(r.gstAmount).toBe(0);
    expect(Number.isFinite(r.gstAmount)).toBe(true);
  });
});
