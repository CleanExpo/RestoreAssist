/**
 * RA-7650 — one calculation of an estimate's totals, shared by the browser and
 * the save route, that counts every line.
 */
import { describe, expect, it } from "vitest";
import { computeEstimateTotals, estimateLineSubtotal } from "../totals";

const rateTables = {
  equipment: { airMover: { day: 40, week: 160, month: 500 } },
};
const noMarkups = {};
const markups = {
  overheadsPercent: 15,
  profitPercent: 20,
  profitAppliedAfter: true,
  contingencyPercent: 10,
  escalationPercent: 5,
  roundTo: 5,
};
const line = (over: Record<string, unknown>) => ({
  category: "Mitigation/Drying",
  description: "Line",
  qty: 1,
  rate: 0,
  ...over,
});
const base = (t: ReturnType<typeof computeEstimateTotals>["totals"]) =>
  t.labourSubtotal +
  t.equipmentSubtotal +
  t.chemicalsSubtotal +
  t.subcontractorSubtotal +
  t.travelSubtotal +
  t.wasteSubtotal;

describe("computeEstimateTotals", () => {
  // RA-8967: quarter hours at $85 leave 5 cents on a subtotal, so GST lands on
  // a half cent. A floating-point multiply rounded some of those down.
  it.each([
    [2560.85, 10, 256.09, 2816.94],
    [2561.25, 10, 256.13, 2817.38],
    [1000.1, 15, 150.02, 1150.12],
  ])("rounds a half cent of GST up: %s at %s%%", (rate, gstRate, gst, total) => {
    const { totals } = computeEstimateTotals(
      [line({ rate })],
      rateTables,
      noMarkups,
      gstRate,
    );
    expect([totals.gst, totals.totalIncGST]).toEqual([gst, total]);
  });

  it("counts a Labour, a Materials, an Uncategorised and an equipment line", () => {
    const { totals } = computeEstimateTotals(
      [
        line({ category: "Labour", description: "Call out", rate: 100 }),
        line({ category: "Materials", description: "Plasterboard", rate: 50 }),
        line({ category: "Uncategorised", description: "Sundry", rate: 25 }),
        line({
          code: "EQ-1",
          description: "Air Mover - 2 units × 3 days",
          qty: 6,
          equipmentData: { type: "Air Mover", quantity: 2, duration: 3 },
        }),
      ],
      rateTables,
      noMarkups,
      10,
    );
    expect(totals.labourSubtotal).toBe(100);
    expect(totals.chemicalsSubtotal).toBe(75);
    expect(totals.equipmentSubtotal).toBe(240);
    expect(totals.subtotalExGST).toBe(415);
    expect(totals.gst).toBe(41.5);
    expect(totals.totalIncGST).toBe(456.5);
  });

  it.each([
    "Prelims & Site Setup",
    "Mitigation/Drying",
    "Demolition/Removal",
    "Restoration/Build-Back",
    "Specialist Services",
    "Contents",
    "Travel & Logistics",
    "Compliance & Testing",
    "Project Management/Admin",
    "Labour",
    "Equipment",
    "Anything a cost library calls it",
    "",
  ])("leaves no line out for category %j", (category) => {
    const { totals } = computeEstimateTotals(
      [line({ category, description: "Item", rate: 10 })],
      rateTables,
      noMarkups,
      10,
    );
    expect(base(totals)).toBe(10);
  });

  it("keeps the markup bases for lines that were already counted", () => {
    // One line in each of the six existing buckets. The figures are worked by
    // hand from the formulas the screen used before the calculation was shared.
    const { totals } = computeEstimateTotals(
      [
        line({ code: "LAB-1", rate: 1000 }),
        line({ code: "EQ-1", rate: 500 }),
        line({ code: "CHEM-1", rate: 200 }),
        line({ category: "Specialist Services", rate: 300 }),
        line({ category: "Travel & Logistics", rate: 40 }),
        line({ description: "Tip fee", rate: 60 }),
      ],
      rateTables,
      markups,
      10,
    );
    expect(totals).toEqual({
      labourSubtotal: 1000,
      equipmentSubtotal: 500,
      chemicalsSubtotal: 200,
      subcontractorSubtotal: 300,
      travelSubtotal: 40,
      wasteSubtotal: 60,
      overheads: 270,
      profit: 414,
      contingency: 150,
      escalation: 90,
      subtotalExGST: 3024,
      gst: 302.4,
      totalIncGST: 3325,
    });
  });

  it("adds no markup to a line that no other bucket claims", () => {
    const { totals } = computeEstimateTotals(
      [line({ category: "Materials", description: "Timber", rate: 100 })],
      rateTables,
      { ...markups, roundTo: 0 },
      15,
    );
    expect(totals.subtotalExGST).toBe(100);
    expect(totals.totalIncGST).toBe(115);
  });

  it("gives cents that add up", () => {
    const { totals } = computeEstimateTotals(
      [
        line({ category: "Labour", rate: 2131.17 }),
        line({ category: "Labour", rate: 6244.35 }),
      ],
      null,
      null,
      10,
    );
    expect(totals.subtotalExGST).toBe(8375.52);
    expect(totals.gst).toBe(837.55);
    expect(totals.totalIncGST).toBe(9213.07);
  });

  it("never yields NaN from missing or unreadable figures", () => {
    const { totals, lineItems } = computeEstimateTotals(
      [
        line({ qty: "two", rate: "ten" }),
        line({
          equipmentData: { type: "Air Mover", quantity: "x", duration: null },
        }),
        line({ qty: undefined, rate: undefined }),
      ],
      undefined,
      { overheadsPercent: "abc" },
      10,
    );
    expect(Object.values(totals).every(Number.isFinite)).toBe(true);
    expect(lineItems.map((item) => item.subtotal)).toEqual([0, 0, 0]);
  });
});

describe("estimateLineSubtotal", () => {
  it("prices an equipment line by day, week or month", () => {
    const eq = (duration: number) =>
      estimateLineSubtotal(
        line({ equipmentData: { type: "Air Mover", quantity: 2, duration } }),
        rateTables,
      );
    expect(eq(3)).toBe(240);
    expect(eq(10)).toBe(640);
    expect(eq(40)).toBe(2000);
  });

  it("keeps a saved line's amount when it has no rate of its own", () => {
    // An equipment line as the database returns it: rate 0, no equipmentData.
    expect(
      estimateLineSubtotal(
        line({ code: "EQ-1", qty: 6, rate: 0, subtotal: 240 }),
        rateTables,
      ),
    ).toBe(240);
  });

  it("leaves an unpriced line at zero", () => {
    expect(
      estimateLineSubtotal(line({ qty: 30, rate: 0, subtotal: 0 }), rateTables),
    ).toBe(0);
  });

  it("uses qty x rate over a stale subtotal", () => {
    expect(
      estimateLineSubtotal(line({ qty: 3, rate: 20, subtotal: 1 }), rateTables),
    ).toBe(60);
  });
});
