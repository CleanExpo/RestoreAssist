/**
 * RA-9215: whatever the import leaves out, the owner is told; what it can't
 * report, it refuses. The first review found the PDF reader cutting every line
 * past 5,000 without a word. Synthetic fixtures only.
 */
import { describe, expect, it } from "vitest";
import ExcelJS from "exceljs";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { getGstTreatment } from "@/lib/gst-rules";
import { buildCostItemDrafts, parseRequirements, parseReviewedRows } from "../confirm";
import { MAX_PDF_CALLS, MAX_PDF_CHARS_PER_CALL, pdfTextToProposal } from "../pdf";
import { readUploadedFile } from "../read-file";
import { gridToProposal, parseCsv } from "../spreadsheet";

const LIMIT = 5_000;
const SLOW = 120_000;

const row = (code: string, amount: number, quote: string) => ({
  code, description: `Line ${code}`, unit: "day", amount, gst: "exclusive", category: "Drying", page: 1, quote,
});
const rateLines = (n: number) => Array.from({ length: n }, (_, i) => `R-${String(i).padStart(4, "0")} day $1.00`);
const answer = (rows: object[], requirements: object[] = []) => async () => JSON.stringify({ rows, requirements });
/** A reader that returns every rate line it is sent. */
const readAll = (lines: string[]) =>
  pdfTextToProposal(lines.join("\n"), "big.pdf", async (_s, user) =>
    JSON.stringify({
      rows: user.split("\n").filter((l) => l.startsWith("R-")).map((l) => row(l.slice(0, 6), 1, l)),
      requirements: [],
    }),
  );
const csv = (text: string) => gridToProposal([{ sheet: "CSV", rows: parseCsv(text) }], "r.csv", "csv");
/** Shown for every PDF, whatever the AI returned. */
const checkPages = (pages: string) =>
  `AI read this PDF, and it can miss lines and prices. This list may be incomplete. Check every price on ${pages} against the file.`;
const told = (p: { unread: string[] }) => p.unread.join(" | ");

async function realPdf(pages: string[][]): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const lines of pages) {
    const page = doc.addPage([600, 800]);
    lines.forEach((line, i) => page.drawText(line, { x: 40, y: 740 - i * 20, size: 11, font }));
  }
  return Buffer.from(await doc.save());
}

describe("the 5,000-line limit", () => {
  it.each([5_001, 5_050])("names the lines of a %s-line PDF that were left out", async (n) => {
    const p = await readAll(rateLines(n));
    expect(p.rows).toHaveLength(LIMIT);
    expect(told(p)).toContain(`${n - LIMIT} more`);
  }, SLOW);

  it("says so when one answer alone holds more lines than the limit", async () => {
    const line = "R-0000 day $1.00";
    const p = await pdfTextToProposal(line, "big.pdf", answer(Array.from({ length: LIMIT + 3 }, () => row("R-0000", 1, line))));
    expect(p.rows).toHaveLength(LIMIT);
    expect(told(p)).toContain("3 more");
  }, SLOW);

  it("says nothing about a PDF that fits exactly", async () => {
    const p = await readAll(rateLines(LIMIT));
    expect(p.rows).toHaveLength(LIMIT);
    expect(p.unread).toEqual([checkPages("page 1")]);
  }, SLOW);

  it("counts and places the lines left out of a spreadsheet, across worksheets", () => {
    const sheet = (name: string, n: number) => ({ sheet: name, rows: [["Description", "Unit", "Rate"], ...rateLines(n).map((d) => [d, "day", "1"])] });
    const p = gridToProposal([sheet("A", LIMIT), sheet("B", 2)], "r.xlsx", "xlsx");
    expect(p.rows).toHaveLength(LIMIT);
    expect(told(p)).toMatch(/2 more.*B!2/);
    expect(gridToProposal([sheet("A", LIMIT)], "r.xlsx", "xlsx").unread).toEqual([]);
  });
});

describe("a PDF", () => {
  const A = "D-01 Air mover per day $42.50";
  const B = "D-02 Dehumidifier per day $125.00";

  const CALL_OUT = "Call-out $95.00";
  const TWO = "Air mover $42.50 Dehumidifier $125.00";
  const term = { kind: "other", text: "Call-out fee", page: 1, quote: CALL_OUT };

  // We can't prove what the AI missed, so no list ever looks checked (RA-9215).
  it.each([
    ["misses the second of two lines that are the same", `${A}\n${A}`, answer([row("D-01", 42.5, A)]), "page 1"],
    ["returns a price only as a contract term", `${A}\n${CALL_OUT}`, answer([row("D-01", 42.5, A)], [term]), "page 1"],
    ["returns one of two prices on a line", TWO, answer([row("D-01", 42.5, TWO)]), "page 1"],
    ["misses a whole page", `${A}\f${B}`, answer([row("D-01", 42.5, A)]), "pages 1 to 2"],
    ["returns everything", `${A}\n${B}`, answer([row("D-01", 42.5, A), row("D-02", 125, B)]), "page 1"],
    ["returns nothing", A, answer([]), "page 1"],
  ])("says the list may be incomplete and where to check when the AI %s", async (_case, doc, ask, pages) => {
    expect((await pdfTextToProposal(doc, "c.pdf", ask)).unread).toEqual([checkPages(pages)]);
  });

  it("names a page with no readable text when others have some", async () => {
    const p = await readUploadedFile(await realPdf([[A], [], [B]]), "part-scan.pdf", "pdf", answer([row("D-01", 42.5, A), row("D-02", 125, B)]));
    expect(told(p)).toMatch(/no readable text.*page 2/i);
    expect(p.unread).toContain(checkPages("pages 1, 3"));
  });

  it("takes no price from a quote that cuts a number short", async () => {
    const doc = "Air mover $150.00 per day";
    for (const [amount, quote] of [[15, "Air mover $15"], [150, "Air mover $150"], [50, "50.00 per day"]] as const) {
      const p = await pdfTextToProposal(doc, "c.pdf", answer([row("D-01", amount, quote)]));
      expect(p.rows).toEqual([]);
      expect(told(p)).toMatch(/1 line.*left out/);
    }
    const whole = await pdfTextToProposal(`${doc}\f1,150.00`, "c.pdf", answer([row("D-01", 150, "$150.00 per day")]));
    expect(whole.rows.map((r) => r.amount)).toEqual([150]);
  });

  it("says where it stopped when the file needs too many AI calls", async () => {
    const pages = Array.from({ length: MAX_PDF_CALLS + 2 }, () => "x ".repeat(MAX_PDF_CHARS_PER_CALL / 2 - 1));
    const p = await pdfTextToProposal(pages.join("\f"), "c.pdf", answer([]));
    expect(told(p)).toMatch(/stopped before pages 61 to 62/);
  });

  it("does not accept an answer whose contract terms can't be read", async () => {
    const p = await pdfTextToProposal(A, "c.pdf", async () => JSON.stringify({ rows: [row("D-01", 42.5, A)], requirements: "see page 4" }));
    expect(told(p)).toMatch(/couldn't be read/);
  });

  it("says when contract terms were left out, and keeps the rest whole", async () => {
    const quote = "Payment in 14 days";
    const term = (text: string) => ({ kind: "payment_terms", text, page: 1, quote });
    const doc = `${A}\n${quote}`;
    const many = await pdfTextToProposal(doc, "c.pdf", answer([row("D-01", 42.5, A)], Array.from({ length: 203 }, (_, i) => term(`Term ${i}`))));
    expect(many.requirements).toHaveLength(200);
    expect(told(many)).toMatch(/3 contract terms/);
    const long = await pdfTextToProposal(doc, "c.pdf", answer([row("D-01", 42.5, A)], [term("x".repeat(1_001)), term("Short")]));
    expect(long.requirements.map((r) => r.text)).toEqual(["Short"]);
    expect(told(long)).toMatch(/1 contract term /);
  });

  it("says that contract terms can't be saved without a price line", async () => {
    const quote = "Payment in 14 days";
    const p = await pdfTextToProposal(quote, "c.pdf", answer([], [{ kind: "payment_terms", text: "14 days", page: 1, quote }]));
    expect(told(p)).toMatch(/no price lines.*contract terms/i);
  });
});

describe("a spreadsheet", () => {
  it("names columns that were not used", () => {
    const p = csv("Description,Unit,Rate,After hours rate,\nAir mover,day,40,60,call first\n");
    expect(told(p)).toMatch(/After hours rate/);
    expect(told(p)).toMatch(/column E/);
    expect(csv("Description,Unit,Rate,Notes\nAir mover,day,40,\n").unread).toEqual([]);
  });

  it("names the lines it took for totals, and keeps a priced line that only starts with the word", () => {
    const p = csv("Description,Unit,Rate\nAir mover,day,40\nTotal loss clean,each,500\nTotal,,540\n");
    expect(p.rows.map((r) => r.description)).toEqual(["Air mover", "Total loss clean"]);
    expect(told(p)).toMatch(/totals.*CSV!4/);
  });

  it("proposes no price for a figure whose commas aren't thousands", () => {
    const p = csv('Description,Unit,Rate\nA,day,"1.234,50"\nB,day,"1,5"\nC,day,"1,234.50"\n');
    expect(p.rows.map((r) => r.amount)).toEqual([null, null, 1234.5]);
    expect(p.rows[0].warnings.join(" ")).toContain("1.234,50");
  });

  it("keeps a quotation mark inside a cell, and refuses one that never closes", async () => {
    const p = csv('Description,Unit,Rate\n2" hose,each,5\nAir mover,day,40\n');
    expect(p.rows.map((r) => r.description)).toEqual(['2" hose', "Air mover"]);
    const open = Buffer.from('Description,Unit,Rate\n"Air mover,day,40\nDehumidifier,day,125\n');
    await expect(readUploadedFile(open, "r.csv", "csv", null)).rejects.toMatchObject({ name: "UnreadableFileError" });
  });

  it("says when a CSV holds characters it can't read", async () => {
    const latin1 = Buffer.from("Description,Unit,Rate\nCaf\xe9 clean,day,40\n", "latin1");
    expect(told(await readUploadedFile(latin1, "r.csv", "csv", null))).toMatch(/characters/);
  });

  it("says why a formula or an error has no price, instead of calling it blank", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Rates");
    ws.addRow(["Description", "Unit", "Rate"]);
    ws.addRow(["Air mover", "day", { formula: "1+1" }]);
    ws.addRow(["Dehumidifier", "day", { error: "#REF!" }]);
    const p = await readUploadedFile(Buffer.from(await wb.xlsx.writeBuffer()), "r.xlsx", "xlsx", null);
    expect(p.rows.map((r) => r.amount)).toEqual([null, null]);
    expect(p.rows[0].warnings.join(" ")).toMatch(/formula/);
    expect(p.rows[1].warnings.join(" ")).toMatch(/#REF!/);
  });

  it("warns before a price is rounded to the cent", () => {
    const p = csv("Description,Unit,Rate\nAir mover,day,0.125\nDehumidifier,day,42.50\n");
    expect(p.rows[0].warnings.join(" ")).toMatch(/0\.125.*rounded to \$0\.13/);
    expect(p.rows[1].warnings.join(" ")).not.toMatch(/rounded/);
  });

  it("counts the lines above the headings as skipped", () => {
    expect(csv("Acme rates\nValid to June\n\nDescription,Unit,Rate\nAir mover,day,40\n").skippedRows).toBe(2);
  });

  it("keeps two lines that are the same", () => {
    expect(csv("Description,Unit,Rate\nAir mover,day,40\nAir mover,day,40\n").rows).toHaveLength(2);
  });
});

describe("the save refuses what it can't keep whole", () => {
  const term = (text: string) => ({ kind: "other", text, source: { kind: "pdf", page: 1, quote: "q" } });

  it("contract terms", () => {
    expect(parseRequirements(Array.from({ length: 201 }, () => term("x")))).toBeNull();
    expect(parseRequirements([term("x".repeat(1_001))])).toBeNull();
    expect(parseRequirements([term("x"), "junk"])).toBeNull();
    expect(parseRequirements([term("x".repeat(1_000))])).toHaveLength(1);
    expect(parseRequirements(undefined)).toEqual([]);
  });

  it("more lines than the limit", () => {
    expect(parseReviewedRows(Array.from({ length: LIMIT + 1 }, () => ({})))).toBeNull();
  });

  it.each([
    ["description", 500],
    ["unit", 40],
    ["category", 80],
    ["code", 64],
  ])("a long %s", (field, max) => {
    const save = (length: number) =>
      buildCostItemDrafts(
        parseReviewedRows([
          { code: "A1", description: "Air mover", unit: "day", amount: 1, gst: "exclusive", category: "Drying", [field]: "x".repeat(length) },
        ])!,
        getGstTreatment("AU"),
      );
    expect(save(max).errors).toEqual([]);
    const over = save(max + 1);
    expect(over.drafts).toEqual([]);
    expect(over.errors[0].reason).toContain(`${max} characters`);
  });
});
