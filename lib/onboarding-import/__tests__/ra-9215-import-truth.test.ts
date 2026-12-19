/**
 * RA-9215: the import must read what the file says, and say what it could not
 * read. Synthetic fixtures only. The PDF here is a real PDF read by the real
 * library: every earlier test started from text, so none noticed that no PDF
 * could be opened at all.
 */
import { describe, expect, it } from "vitest";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { pricesStated, pdfTextToProposal, verifyAiRows } from "../pdf";
import { readUploadedFile } from "../read-file";
import { gridToProposal, parseCsv } from "../spreadsheet";

async function realPdf(pages: string[][]): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const lines of pages) {
    const page = doc.addPage([600, 800]);
    lines.forEach((line, i) => page.drawText(line, { x: 40, y: 740 - i * 20, size: 11, font }));
  }
  return Buffer.from(await doc.save());
}

const row = (code: string, amount: number, quote: string, gst = "exclusive") => ({
  code,
  description: `Line ${code}`,
  unit: "day",
  amount,
  gst,
  category: "Drying",
  page: 1,
  quote,
});

const csv = (header: string, line: string) =>
  gridToProposal([{ sheet: "CSV", rows: parseCsv(`${header}\n${line}\n`) }], "rates.csv", "csv");

describe("a real PDF", () => {
  it("is read page by page and its prices reach the proposal", async () => {
    const pdf = await realPdf([
      ["Schedule of rates, all prices exclude GST", "D-01 Air mover per day $42.50"],
      ["D-02 Dehumidifier per day $125.00"],
    ]);
    const prompts: string[] = [];
    const p = await readUploadedFile(pdf, "contract.pdf", "pdf", async (_s, user) => {
      prompts.push(user);
      return JSON.stringify({
        rows: [
          row("D-01", 42.5, "D-01 Air mover per day $42.50"),
          { ...row("D-02", 125, "D-02 Dehumidifier per day $125.00"), page: 2 },
        ],
        requirements: [],
      });
    });
    expect(p.rows.map((r) => r.amount)).toEqual([42.5, 125]);
    expect(prompts.join("\n")).toMatch(/\[\[page 2\]\]\s*D-02/);
    expect(p.unread).toEqual([expect.stringContaining("Check every price on pages 1 to 2")]);
  });

  it("with no readable text is refused in plain words", async () => {
    await expect(
      readUploadedFile(await realPdf([[]]), "scan.pdf", "pdf", async () => "{}"),
    ).rejects.toMatchObject({ name: "UnreadableFileError", message: expect.stringMatching(/no readable text/) });
  });
});

describe("nothing in a PDF is dropped in silence", () => {
  it("sends the whole of a long page, not just its first part", async () => {
    const lines = Array.from({ length: 900 }, (_, i) => `L-${i} Synthetic rate line per day $${i + 1}.00`);
    const seen: string[] = [];
    await pdfTextToProposal(lines.join("\n"), "long.pdf", async (_s, user) => {
      seen.push(user);
      return '{"rows":[],"requirements":[]}';
    });
    const all = seen.join("\n");
    expect(lines.filter((l) => !all.includes(l))).toEqual([]);
    for (const s of seen) expect(s).toMatch(/\[\[page 1\]\]/);
  });

  it("asks again in smaller parts when an answer is cut off", async () => {
    const lines = Array.from({ length: 80 }, (_, i) => `L-${i} Synthetic rate line per day $${i + 1}.00`);
    const p = await pdfTextToProposal(lines.join("\n"), "dense.pdf", async (_s, user) => {
      const here = lines.filter((l) => user.includes(`${l}\n`) || user.endsWith(l));
      const full = JSON.stringify({ rows: here.map((l) => row(l.split(" ")[0], Number(l.split("$")[1]), l)), requirements: [] });
      return here.length > 25 ? full.slice(0, 900) : full; // the model ran out of room
    });
    expect(p.rows).toHaveLength(80);
    expect(p.unread).toEqual([expect.stringContaining("Check every price on page 1 ")]);
  });

  it("names the pages it could not read instead of counting them as headings", async () => {
    const p = await pdfTextToProposal("Page one text\fPage two text", "bad.pdf", async () => "Sorry, I can't help");
    expect(p.rows).toEqual([]);
    expect(p.unread.join(" ")).toMatch(/Part of pages 1 to 2 couldn't be read/);
    expect(p.skippedRows).toBe(0);
  });

  it("says when lines were left out because they don't match the file", async () => {
    const doc = "D-01 Air mover per day $42.50";
    const p = await pdfTextToProposal(doc, "c.pdf", async () =>
      JSON.stringify({ rows: [row("D-01", 42.5, doc), row("D-09", 10, "D-09 not in the file $10.00")], requirements: [] }),
    );
    expect(p.rows).toHaveLength(1);
    expect(p.unread.join(" ")).toMatch(/1 line.*left out/);
    expect(p.skippedRows).toBe(0); // the page calls these "headings, blanks or totals"
  });

  it("names a worksheet with no price columns", () => {
    const p = gridToProposal(
      [
        { sheet: "Cover", rows: [["Welcome"]] },
        { sheet: "Rates", rows: [["Description", "Rate"], ["Air mover", "40"]] },
      ],
      "rates.xlsx",
      "xlsx",
    );
    expect(p.rows).toHaveLength(1);
    expect(p.unread.join(" ")).toContain("Cover");
  });
});

describe("a price must be the price in the quote", () => {
  it.each([
    [5, "D-02 Dehumidifier per day $150.00"],
    [50, "D-02 Dehumidifier per day $150.00"],
    [2, "D-02 Dehumidifier per day $125.00"],
    [25, "Dehumidifier per day 125.00"],
    [24, "Attendance within 24 hours $180.00"],
  ])("refuses %s from %s", (amount, quote) => {
    expect(pricesStated(quote, quote).prices.includes(amount)).toBe(false);
  });

  it.each([
    [150, "D-02 Dehumidifier per day $150.00"],
    [1250, "Make safe $ 1,250"],
    [42.5, "Air mover 42.50/day"],
    [42.5, "Air mover per day 42.5"],
    [95, "Technician per hour 95"],
  ])("accepts %s from %s", (amount, quote) => {
    expect(pricesStated(quote, quote).prices.includes(amount)).toBe(true);
  });

  it("does not take GST from the AI when the document never mentions tax", () => {
    const doc = "D-01 Air mover per day $42.50";
    const v = verifyAiRows({ rows: [row("D-01", 42.5, doc, "inclusive")] }, doc);
    expect(v.rows[0].gst).toBe("unknown");
  });
});

describe("GST wording in a spreadsheet", () => {
  it.each([
    ["Exempt", "gst_free"],
    ["GST exempt", "gst_free"],
    ["GST free", "gst_free"],
    ["Inclusive", "inclusive"],
    ["Inc GST", "inclusive"],
    ["Excl. GST", "exclusive"],
    ["plus GST", "exclusive"],
    // These say the line is taxed, or nothing clear, never whether the price includes it.
    ["GST on Income", "unknown"],
    ["Not included", "unknown"],
    ["Yes", "unknown"],
    ["10%", "unknown"],
  ])("a GST cell of %s is %s", (cell, expected) => {
    expect(csv("Description,Unit,Rate,GST", `Air mover,day,110,${cell}`).rows[0].gst).toBe(expected);
  });

  it("a taxed line under an inclusive price heading stays inclusive", () => {
    expect(csv("Description,Unit,Price inc GST,GST", "Air mover,day,110,Yes").rows[0].gst).toBe("inclusive");
  });

  it("a cell that contradicts the heading is left for the owner", () => {
    expect(csv("Description,Unit,Price inc GST,GST", "Air mover,day,110,Excl").rows[0].gst).toBe("unknown");
  });

  it.each([
    ["Rate (excl. GST)", "exclusive"],
    ["Price including GST", "inclusive"],
    ["Unit price excluding GST", "exclusive"],
  ])("the price heading %s is recognised as %s", (header, expected) => {
    const p = csv(`Description,Unit,${header}`, "Air mover,day,110");
    expect(p.rows).toHaveLength(1);
    expect(p.rows[0].gst).toBe(expected);
  });

  it("uses the Description column, not the item number beside it", () => {
    const p = csv("Item,Description,Unit,Rate", "1.1,Air mover,day,40");
    expect(p.rows[0]).toMatchObject({ code: "1.1", description: "Air mover" });
  });
});
