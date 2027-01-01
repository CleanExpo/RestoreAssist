/**
 * Agentic onboarding phase 1: the readers. Synthetic fixtures only.
 */
import { describe, expect, it } from "vitest";
import ExcelJS from "exceljs";
import { gridToProposal, parseCsv, readAmount, readXlsx } from "../spreadsheet";
import {
  pricesStated,
  chunkPages,
  pdfTextToProposal,
  quoteIsInDocument,
  verifyAiRows,
  MAX_PDF_CHARS_PER_CALL,
} from "../pdf";
import { sourceRefOf } from "../types";

const CSV = [
  "Synthetic Strata Co — schedule of rates",
  "",
  'Item Code,Description,UOM,"Rate (inc GST)",Notes',
  "Drying,,,,",
  "WD-101,Air mover per day,day,\"$44.00\",",
  "WD-102,Dehumidifier LGR per day,day,132,",
  "WD-103,Moisture mapping,each,TBA,",
  "Labour,,,,",
  "LB-01,\"Technician, standard hours\",hour,\"1,099.50\",",
  "Subtotal,,,999,",
].join("\r\n");

describe("spreadsheet reader", () => {
  it("parses quoted CSV fields, escaped commas and CRLF", () => {
    const rows = parseCsv('a,"b, c","d ""e"""\r\n1,2,3');
    expect(rows).toEqual([["a", "b, c", 'd "e"'], ["1", "2", "3"]]);
  });

  it("reads a price only when it is a clean number", () => {
    expect(readAmount("$1,234.50")).toBe(1234.5);
    expect(readAmount("132")).toBe(132);
    expect(readAmount("TBA")).toBeNull();
    expect(readAmount("-5")).toBeNull();
    expect(readAmount("12abc")).toBeNull();
  });

  it("finds the header, uses section headings as categories, cites rows and skips totals", () => {
    const p = gridToProposal([{ sheet: "CSV", rows: parseCsv(CSV) }], "rates.csv", "csv");
    expect(p.rows.map((r) => r.code)).toEqual(["WD-101", "WD-102", "WD-103", "LB-01"]);
    expect(p.rows[0]).toMatchObject({
      description: "Air mover per day",
      unit: "day",
      amount: 44,
      gst: "inclusive", // from the "Rate (inc GST)" header
      category: "Drying",
      source: { kind: "sheet", sheet: "CSV", row: 5 },
    });
    expect(p.rows[3]).toMatchObject({ amount: 1099.5, category: "Labour", description: "Technician, standard hours" });
    expect(sourceRefOf(p.rows[3].source)).toBe("CSV!9");
    expect(p.usedAi).toBe(false);
  });

  it("never invents a price: an unreadable price is proposed as null with a warning", () => {
    const p = gridToProposal([{ sheet: "CSV", rows: parseCsv(CSV) }], "rates.csv", "csv");
    const tba = p.rows.find((r) => r.code === "WD-103")!;
    expect(tba.amount).toBeNull();
    expect(tba.warnings.join(" ")).toMatch(/can't be sure what price "TBA"/);
  });

  it("reads an XLSX workbook the same way and keeps the sheet name", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Rates 2027");
    ws.addRow(["Code", "Description", "Unit", "Price ex GST", "GST"]);
    ws.addRow(["X1", "Antimicrobial application", "m2", 6.5, "GST free"]);
    ws.addRow(["X2", "Make safe call-out", "each", 180, "Yes"]);
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    const p = gridToProposal(await readXlsx(buf), "rates.xlsx", "xlsx");
    expect(p.rows).toHaveLength(2);
    expect(p.rows[0]).toMatchObject({ code: "X1", amount: 6.5, gst: "gst_free", source: { sheet: "Rates 2027", row: 2 } });
    expect(p.rows[1]).toMatchObject({ amount: 180, gst: "exclusive" });
  });
});

const DOC = [
  "SYNTHETIC PANEL AGREEMENT",
  "Schedule 2 — Rates (all prices exclude GST)",
  "D-01 Air mover hire per day $42.50",
  "D-02 LGR dehumidifier hire per day $125.00",
  "Payment: invoices are payable 30 days from date of invoice.",
  "Evidence: minimum 10 photographs per affected room.",
].join("\n");

describe("PDF reader checks the AI against the document", () => {
  it("quote and price matching", () => {
    expect(quoteIsInDocument("D-01 Air mover hire per day $42.50", DOC)).toBe(true);
    expect(quoteIsInDocument("D-99 Ozone machine $300", DOC)).toBe(false);
    expect(pricesStated("Air mover hire per day $42.50", "Air mover hire per day $42.50").prices.includes(42.5)).toBe(true);
    expect(pricesStated("Thing $1,250.00", "Thing $1,250.00").prices.includes(1250)).toBe(true);
    expect(pricesStated("Air mover hire per day $42.50", "Air mover hire per day $42.50").prices.includes(45)).toBe(false);
  });

  it("drops rows whose quote isn't in the document, and drops prices not in the quote", () => {
    const v = verifyAiRows(
      {
        rows: [
          { code: "D-01", description: "Air mover hire", unit: "day", amount: 42.5, gst: "exclusive", category: "Drying", page: 1, quote: "D-01 Air mover hire per day $42.50" },
          // invented price: quote is real, price isn't in it
          { code: "D-02", description: "LGR dehumidifier", unit: "day", amount: 150, gst: "exclusive", category: "Drying", page: 1, quote: "D-02 LGR dehumidifier hire per day $125.00" },
          // invented line: quote isn't in the document
          { code: "D-99", description: "Ozone machine", unit: "day", amount: 300, gst: "exclusive", category: "Drying", page: 1, quote: "D-99 Ozone machine $300" },
        ],
        requirements: [
          { kind: "payment_terms", text: "30 days from invoice", page: 1, quote: "invoices are payable 30 days from date of invoice" },
          { kind: "evidence", text: "Drone footage required", page: 1, quote: "drone footage of the roof" },
        ],
      },
      DOC,
    );
    expect(v.rows.map((r) => r.code)).toEqual(["D-01", "D-02"]);
    expect(v.rows[0].amount).toBe(42.5);
    expect(v.rows[1].amount).toBeNull();
    expect(v.rows[1].warnings.join(" ")).toMatch(/isn't clear in the document/);
    expect(v.requirements).toHaveLength(1);
    expect(v.requirements[0].kind).toBe("payment_terms");
    expect(v.dropped).toBe(2);
  });

  it("reads long documents in chunks under the per-call limit", async () => {
    const pages = Array.from({ length: 6 }, (_, i) => `Page ${i + 1} ` + "x".repeat(9_000));
    const chunks = chunkPages(pages);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.text.length).toBeLessThanOrEqual(MAX_PDF_CHARS_PER_CALL + 20);

    const calls: string[] = [];
    const proposal = await pdfTextToProposal(DOC, "panel.pdf", async (_sys, user) => {
      calls.push(user);
      return '```json\n{"rows":[{"code":"D-01","description":"Air mover hire","unit":"day","amount":42.5,"gst":"exclusive","category":"Drying","page":1,"quote":"D-01 Air mover hire per day $42.50"}],"requirements":[]}\n```';
    });
    expect(calls).toHaveLength(1);
    expect(proposal).toMatchObject({ fileKind: "pdf", usedAi: true });
    expect(proposal.rows).toHaveLength(1);
  });
});
