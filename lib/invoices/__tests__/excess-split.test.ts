import { describe, expect, it } from "vitest";
import {
  EXCESS_LINE_CATEGORY,
  EXCESS_ROUNDING_DESCRIPTION,
  ExcessSplitError,
  excessSplitAvailableFor,
  isExcessSplitLine,
  lineMayBeNegative,
  planExcessSplit,
} from "../excess-split";
import { ROUNDING_LINE_CATEGORY } from "../rounding-line";
import { calculateInvoiceTotals } from "../calc";

const plan = (excessCents: number, gstRatePercent = 10, total = 1_000_000) =>
  planExcessSplit({
    excessCents,
    insurerTotalIncGstCents: total,
    gstRatePercent,
    insurerInvoiceNumber: "RA-2026-0001",
    excessInvoiceNumber: "RA-2026-0002-X",
  });

const sum = (lines: { total: number }[]) => lines.reduce((s, l) => s + l.total, 0);

describe("planExcessSplit", () => {
  it("a $500 excess at 10% totals exactly $500 and credits exactly $500", () => {
    const p = plan(50_000);
    expect(p.homeownerTotals.totalIncGST).toBe(50_000);
    expect(sum(p.homeownerLines)).toBe(50_000);
    expect(sum(p.insurerCreditLines)).toBe(-50_000);
  });

  it.each([10, 15, 0])("every excess from 1c to $20 is exact at %s%%", (rate) => {
    for (let cents = 1; cents <= 2000; cents++) {
      const p = plan(cents, rate);
      expect(sum(p.homeownerLines)).toBe(cents);
      expect(sum(p.insurerCreditLines)).toBe(-cents);
    }
  });

  it("each line obeys the invoice's own line rule, so a later save cannot move the totals", () => {
    for (const cents of [1, 5, 50_000, 123_457, 99_999]) {
      const p = plan(cents);
      const recomputed = calculateInvoiceTotals({
        lineItems: p.homeownerLines,
        defaultGstRatePercent: 10,
      });
      expect(recomputed.totalIncGST).toBe(cents);
      const credit = calculateInvoiceTotals({
        lineItems: p.insurerCreditLines,
        defaultGstRatePercent: 10,
      });
      expect(credit.totalIncGST).toBe(-cents);
    }
  });

  it("names the other invoice on each side", () => {
    const p = plan(50_000);
    expect(p.homeownerLines[0].description).toContain("RA-2026-0001");
    expect(p.insurerCreditLines[0].description).toContain("RA-2026-0002-X");
    expect(p.homeownerLines[0].category).toBe(EXCESS_LINE_CATEGORY);
  });

  it("an odd cent goes on a GST-free Rounding line marked as the excess's", () => {
    const p = plan(5); // 5c is unreachable by one 10% line
    expect(p.homeownerLines).toHaveLength(2);
    expect(p.homeownerLines[1].category).toBe(ROUNDING_LINE_CATEGORY);
    expect(p.homeownerLines[1].description).toBe(EXCESS_ROUNDING_DESCRIPTION);
    expect(p.homeownerLines[1].gstRate).toBe(0);
  });

  it("refuses an excess of zero, below zero, or not less than the invoice total", () => {
    expect(() => plan(0)).toThrow(ExcessSplitError);
    expect(() => plan(-100)).toThrow(ExcessSplitError);
    expect(() => plan(10_000, 10, 10_000)).toThrow(/less than the invoice total/);
    expect(() => plan(10.5)).toThrow(ExcessSplitError);
  });
});

describe("line helpers", () => {
  it("only Rounding and excess lines may be negative", () => {
    expect(lineMayBeNegative(ROUNDING_LINE_CATEGORY)).toBe(true);
    expect(lineMayBeNegative(EXCESS_LINE_CATEGORY)).toBe(true);
    expect(lineMayBeNegative("Labour")).toBe(false);
    expect(lineMayBeNegative(null)).toBe(false);
  });

  it("undo removes the split's lines and leaves an estimate's own Rounding line", () => {
    expect(isExcessSplitLine({ category: EXCESS_LINE_CATEGORY, description: "x" })).toBe(true);
    expect(
      isExcessSplitLine({ category: ROUNDING_LINE_CATEGORY, description: EXCESS_ROUNDING_DESCRIPTION }),
    ).toBe(true);
    expect(isExcessSplitLine({ category: ROUNDING_LINE_CATEGORY, description: "Rounding" })).toBe(false);
    expect(isExcessSplitLine({ category: "Labour", description: "x" })).toBe(false);
  });
});

describe("the split is an option for insurer clients only", () => {
  it("is available for an INSURER client and nothing else", () => {
    expect(excessSplitAvailableFor("INSURER")).toBe(true);
    for (const t of ["PRIVATE", "COMMERCIAL", "OTHER", null, undefined, "insurer"]) {
      expect(excessSplitAvailableFor(t as string | null | undefined)).toBe(false);
    }
  });
});
