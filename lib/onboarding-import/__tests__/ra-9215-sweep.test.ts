/**
 * RA-9215, from the review sweep. GST in a PDF comes from the document's own
 * words and only stands when the reader agrees; a missing unit is left for the
 * owner; a damaged workbook is refused in plain words.
 */
import { describe, expect, it } from "vitest";
import { verifyAiRows } from "../pdf";
import { fileKindOf, readUploadedFile } from "../read-file";
import { gridToProposal, parseCsv } from "../spreadsheet";

const LINE = "D-01 Air mover per day $42.50";
const read = (doc: string, gst: string, quote = LINE, unit = "day") =>
  verifyAiRows(
    { rows: [{ code: "D-01", description: "Air mover", unit, amount: 42.5, gst, category: "Drying", page: 1, quote }], requirements: [] },
    doc,
  ).rows[0];

describe("GST in a PDF", () => {
  it.each([
    ["All prices exclude GST.", "exclusive"],
    ["Rates do not include GST.", "exclusive"],
    ["Rates are plus GST.", "exclusive"],
    ["GST is not included.", "exclusive"],
    ["All prices include GST.", "inclusive"],
    ["Rates are inclusive of GST.", "inclusive"],
    ["GST included in all rates.", "inclusive"],
  ])("%s is kept as %s when the reader agrees", (sentence, expected) => {
    const r = read(`${sentence}\n${LINE}`, expected);
    expect(r.gst).toBe(expected);
    expect(r.warnings).toEqual([]);
  });

  it.each([
    ["contradicts the document", "All prices exclude GST.", "inclusive"],
    ["rests on an unrelated tax word", "Tax invoice terms.", "inclusive"],
    ["only mentions GST", "GST number on every invoice.", "exclusive"],
    ["has two wordings to choose from", "Rates exclude GST. Totals include GST.", "exclusive"],
    ["turns one GST-free note into a rule", "Training is GST free.", "gst_free"],
  ])("an answer that %s is left for the owner", (_why, sentence, ai) => {
    const r = read(`${sentence}\n${LINE}`, ai);
    expect(r.gst).toBe("unknown");
    expect(r.warnings.join(" ")).toMatch(/GST/);
  });

  it("wording on the line itself beats wording elsewhere", () => {
    const quote = `${LINE} GST free`;
    expect(read(`All prices exclude GST.\n${quote}`, "gst_free", quote).gst).toBe("gst_free");
  });

  it("does not say the document is silent when it isn't", () => {
    const r = read(`All prices exclude GST.\n${LINE}`, "unknown");
    expect(r.gst).toBe("unknown");
    expect(r.warnings.join(" ")).not.toMatch(/doesn't say/);
  });
});

describe("a missing unit", () => {
  it("is left blank in a PDF and in a spreadsheet, so the owner fills it in", () => {
    expect(read(`All prices exclude GST.\n${LINE}`, "exclusive", LINE, "").unit).toBe("");
    const p = gridToProposal([{ sheet: "CSV", rows: parseCsv("Code,Description,Rate\nA1,Air mover,40\n") }], "r.csv", "csv");
    expect(p.rows[0].unit).toBe("");
  });
});

describe("the uploaded file", () => {
  it("is read by its name before its declared type", () => {
    expect(fileKindOf("rates.pdf", "text/csv")).toBe("pdf");
    expect(fileKindOf("rates", "text/csv")).toBe("csv");
  });

  it("a damaged workbook is refused in plain words", async () => {
    await expect(readUploadedFile(Buffer.from("not a workbook"), "rates.xlsx", "xlsx", null)).rejects.toMatchObject({
      name: "UnreadableFileError",
    });
  });
});
