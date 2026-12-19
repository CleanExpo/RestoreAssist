import { describe, expect, it } from "vitest";
import { getGstTreatment } from "@/lib/gst-rules";
import { buildCostItemDrafts, parseReviewedRows, toExGst } from "../confirm";

const AU = getGstTreatment("AU");
const NZ = getGstTreatment("NZ");

describe("confirm: reviewed rows become price-list lines", () => {
  it("converts GST-inclusive prices with the business's own rate (AU 10%, NZ 15%)", () => {
    expect(toExGst(44, "inclusive", AU)).toBe(40);
    expect(toExGst(115, "inclusive", NZ)).toBe(100);
    expect(toExGst(40, "exclusive", AU)).toBe(40);
    expect(toExGst(6.5, "gst_free", AU)).toBe(6.5);
  });

  it("refuses rows with no price or GST left undecided, naming the row", () => {
    const rows = parseReviewedRows([
      { description: "Air mover", unit: "day", amount: 44, gst: "inclusive", category: "Drying", sourceRef: "CSV!5" },
      { description: "Moisture mapping", unit: "each", amount: null, gst: "exclusive" },
      { description: "Make safe", unit: "each", amount: 180, gst: "unknown" },
      { include: false, description: "Unwanted", unit: "each", amount: null, gst: "unknown" },
    ])!;
    const { drafts, errors } = buildCostItemDrafts(rows, AU);
    expect(errors).toEqual([
      { row: 2, reason: "Enter the price in dollars, such as 1,234.50, or untick the row" },
      { row: 3, reason: "Choose whether the price includes GST" },
    ]);
    expect(drafts).toEqual([
      { code: null, description: "Air mover", unit: "day", category: "Drying", rate: 40, gstTreatment: "exclusive", sourceRef: "CSV!5" },
    ]);
  });

  it("rejects an empty or oversized table and bad prices", () => {
    expect(parseReviewedRows([])).toBeNull();
    expect(parseReviewedRows("nope")).toBeNull();
    const [r] = parseReviewedRows([{ description: "x", unit: "u", amount: -3, gst: "exclusive" }])!;
    expect(r.amount).toBeNull();
  });
});
