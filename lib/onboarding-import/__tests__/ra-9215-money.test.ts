/**
 * RA-9215: a wrong price is worse than a missing one. Every place the import
 * turns text into a number refuses what it can't be sure of.
 */
import { describe, expect, it } from "vitest";
import ExcelJS from "exceljs";
import { getGstTreatment } from "@/lib/gst-rules";
import { buildCostItemDrafts, parseReviewedRows } from "../confirm";
import { amountIsInQuote, quoteIsInDocument, verifyAiRows } from "../pdf";
import { readUploadedFile } from "../read-file";
import { gridToProposal, parseCsv, readAmount } from "../spreadsheet";

/** What can't be a plain price, and the figure each was or could be taken for. */
const NOT_PRICES: [string, number][] = [
  ["1,5", 15],
  ["1.234,50", 1.2345],
  ["1.234", 1.234],
  ["12,34.50", 1234.5],
  ["-40", 40],
  ["(40)", 40],
  ["40-60", 40],
  ["40 to 60", 40],
  ["1.5k", 1.5],
  ["40%", 40],
  ["€40", 40],
  ["40 USD", 40],
  ["1e3", 1000],
  ["0x10", 16],
];
const PRICES: [string, number][] = [["40", 40], ["$40", 40], ["$ 40.5", 40.5], ["1,234.50", 1234.5], ["$1,234,567.00", 0], ["0", 0]];

describe("a spreadsheet cell", () => {
  it.each(NOT_PRICES)("%s is not read as a price", (cell) => expect(readAmount(cell)).toBeNull());
  it.each(PRICES)("%s is", (cell, value) => expect(readAmount(cell)).toBe(value || (cell === "0" ? 0 : null)));

  it("that Excel shows as a percentage or another currency is not a price", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Rates");
    ws.addRow(["Description", "Unit", "Rate"]);
    for (const [value, numFmt] of [[0.1, "0%"], [40, '"€"#,##0.00'], [40, "[$USD] 0.00"], [40, '"$"#,##0.00']] as const) {
      ws.addRow(["Line", "day", value]).getCell(3).numFmt = numFmt;
    }
    const p = await readUploadedFile(Buffer.from(await wb.xlsx.writeBuffer()), "r.xlsx", "xlsx", null);
    expect(p.rows.map((r) => r.amount)).toEqual([null, null, null, 40]);
    expect(p.rows[0].warnings.join(" ")).toContain("10%");
  });
});

describe("a quoted line in a PDF", () => {
  it.each([
    ["Call-out $1,5", 15],
    ["Call-out $1.234,50", 1.234],
    ["Call-out $1.234", 1.234],
    ["Credit -$40.00", 40],
    ["Credit ($40.00)", 40],
    ["Credit $40.00 CR", 40],
    ["Call-out $40-60", 40],
    ["Call-out $40-60", 60],
    ["Call-out $40 to $60", 40],
    ["Call-out $40 to $60", 60],
    ["Call-out $40.00 – $60.00", 60],
    ["Call-out 40 - $60", 60],
    ["Contents cover $1.5k", 1.5],
    ["Cover of $2 million", 2],
    ["Call-out US$40", 40],
    ["Call-out $40 USD", 40],
    ["Call-out €40.00", 40],
    ["Call-out HK$40", 40],
    ["Clean of 40m2", 40],
    ["Line D02", 2],
    ["Margin 10%", 10],
    ["Margin 10.00 %", 10],
    ["Call-out within 24 hours 95", 24],
    ["Call-out within 24 hours 95", 95],
    ["Call-out -$40 for 3", 3],
  ])("%s does not state %s", (quote, amount) => expect(amountIsInQuote(amount, quote)).toBe(false));

  it.each([
    ["Call-out $95ea", 95],
    ["Call-out A$95.00", 95],
    ["Call-out NZ$95.00", 95],
    ["Call-out ($95.00 per visit)", 95],
    ["Call-out - $95.00", 95],
    ["D-01 - $95.00 per 24 hours", 95],
    ["Air mover $42.50/day, $60.00 after hours", 60],
    ["D-02 Dehumidifier, each, 125", 125],
    ["Equipment $1,250.00", 1250],
  ])("%s states %s", (quote, amount) => expect(amountIsInQuote(amount, quote)).toBe(true));

  it("counts when a later place holds it whole", () => {
    expect(quoteIsInDocument("Air mover $150", "Air mover $1500\nAir mover $150 per day")).toBe(true);
    expect(quoteIsInDocument("Air mover $150", "Air mover $1500")).toBe(false);
  });

  it("with two prices asks the owner to check the right one was taken", () => {
    const warnings = (quote: string) =>
      verifyAiRows({ rows: [{ description: "Air mover", unit: "day", amount: 42.5, gst: "exclusive", quote }] }, `Excludes GST\n${quote}`).rows[0].warnings;
    expect(warnings("Air mover $42.50, after hours $60.00").join(" ")).toMatch(/more than one price/);
    expect(warnings("Air mover $42.50")).toEqual([]);
  });
});

describe("the GST column", () => {
  const gst = (cell: string) => gridToProposal([{ sheet: "CSV", rows: parseCsv(`Description,Unit,Rate,GST\nAir mover,day,40,${cell}\n`) }], "r.csv", "csv").rows[0].gst;
  // "No" could mean no GST applies, or that the price doesn't include it.
  it.each(["No", "N", "None", "Yes", "10%", "?"])("%s is left for the owner", (cell) => expect(gst(cell)).toBe("unknown"));
  it.each([["GST free", "gst_free"], ["0%", "gst_free"], ["Exempt", "gst_free"], ["Inc GST", "inclusive"], ["Plus GST", "exclusive"]])("%s is read", (cell, value) =>
    expect(gst(cell)).toBe(value),
  );
});

describe("a price the owner types", () => {
  const save = (amount: unknown) =>
    buildCostItemDrafts(parseReviewedRows([{ description: "Air mover", unit: "day", amount, gst: "exclusive", category: "Drying" }])!, getGstTreatment("AU"));
  it.each(NOT_PRICES)("%s is refused", (typed) => {
    expect(save(typed).drafts).toEqual([]);
    expect(save(typed).errors[0].reason).toMatch(/price/i);
  });
  it("is saved when it is clear", () => {
    expect(save("$1,234.50").drafts[0].rate).toBe(1234.5);
    expect(save("42.5").drafts[0].rate).toBe(42.5);
    expect(save(42.5).drafts[0].rate).toBe(42.5);
  });
});
