// @vitest-environment node
/**
 * RA-8775: the one text-to-PDF renderer. Every assertion reads the strings
 * back from the PDF's own content streams.
 */
import { describe, expect, it } from "vitest";
import { PDFDocument, StandardFonts } from "pdf-lib";
import {
  PRELIMINARY_MARK,
  StoredDataNotPrintableError,
  addTextDocumentToPdf,
  addVersionHistoryToPdf,
  isStructuredReportDocument,
  wrapPdfText,
} from "../render-text-document";
import { AI_OWNERSHIP_WATERMARK } from "../ai-ownership";
import { pdfDrawnStrings, pdfDrawnText } from "./helpers/pdf-drawn-text";

async function render(
  options: Partial<Parameters<typeof addTextDocumentToPdf>[1]> & { content: string },
) {
  const doc = await PDFDocument.create();
  await addTextDocumentToPdf(doc, { title: "Scope of Works", marks: MARKS, ...options });
  const bytes = await doc.save();
  return { bytes, pages: doc.getPageCount(), text: pdfDrawnText(bytes) };
}

const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

const MARKS = { preliminary: true, aiDraftPending: false };

describe("addTextDocumentToPdf", () => {
  it("prints every word of a 1,000 character line", async () => {
    const words = Array.from({ length: 200 }, (_, i) => `w${i}x`);
    const line = words.join(" ");
    expect(line.length).toBeGreaterThanOrEqual(1000);
    const { text } = await render({ content: line });
    for (const word of words) expect(text).toContain(` ${word} `.trimEnd());
    expect(text).toContain(words.join(" "));
  });

  it("prints every character of a single 300 character word, inside the page", async () => {
    const word = Array.from({ length: 300 }, (_, i) => "ABCDEFGHIJ"[i % 10]).join("");
    const doc = await PDFDocument.create();
    await addTextDocumentToPdf(doc, { title: "T", content: word, marks: MARKS });
    const bytes = await doc.save();
    const strings = pdfDrawnStrings(bytes);
    expect(strings.join("")).toContain(word);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (const s of strings.filter((x) => /^[A-J]+$/.test(x))) {
      expect(font.widthOfTextAtSize(s, 10)).toBeLessThanOrEqual(595.28 - 100);
    }
  });

  it("wraps a long heading, a long bold line, a long bullet and a long title", async () => {
    const long = Array.from({ length: 40 }, (_, i) => `part${i}`).join(" ");
    const { text } = await render({
      title: `Title ${long}`,
      content: `## Heading ${long}\n**Bold ${long}**\n- Bullet ${long}\n### Small ${long}`,
    });
    expect(text).toContain(`Title ${long}`);
    expect(text).toContain(`Heading ${long}`);
    expect(text).toContain(`Bold ${long}`);
    expect(text).toContain(`Bullet ${long}`);
    expect(text).toContain(`Small ${long}`);
    expect(text).not.toContain("##");
    expect(text).not.toContain("**");
    // Each was split over lines: no single drawn string holds all 40 parts.
    const doc = await PDFDocument.create();
    await addTextDocumentToPdf(doc, {
      marks: MARKS,
      title: `Title ${long}`,
      content: `## Heading ${long}\n**Bold ${long}**\n- Bullet ${long}\n### Small ${long}`,
    });
    const font = await doc.embedFont(StandardFonts.HelveticaBold);
    const drawnStrings = pdfDrawnStrings(await doc.save());
    for (const drawn of drawnStrings) {
      expect(drawn.includes(long), drawn).toBe(false);
    }
    // The title is the largest text (18 point bold): each of its lines fits.
    const titleLines = drawnStrings.slice(1, drawnStrings.findIndex((s) => s.startsWith("Heading")));
    expect(titleLines.length).toBeGreaterThan(1);
    for (const line of titleLines) {
      expect(font.widthOfTextAtSize(line, 18)).toBeLessThanOrEqual(595.28 - 100);
    }
  });

  it("does not fail on characters outside the font, and keeps their meaning", async () => {
    const { text } = await render({
      title: "Scope \u2192 Works",
      content:
        "\u26A0\uFE0F Amber Warning: Occupied\nRun dehumidifiers while RH \u2265 60 percent\nClient: Nguy\u1EC5n V\u0103n A\n## Step 1 \u2192 Step 2",
      metaLines: ["Claim Reference: R\u20111 \u2264 2"],
    });
    expect(text).toContain("[!] Amber Warning: Occupied");
    expect(text).toContain("RH >= 60 percent");
    expect(text).toContain("Client: Nguyen Van A");
    expect(text).toContain("Step 1 -> Step 2");
    expect(text).toContain("Scope -> Works");
    expect(text).toContain("Claim Reference: R-1 <= 2");
  });

  it("keeps every kind of line break as a line break", async () => {
    const doc = await PDFDocument.create();
    await addTextDocumentToPdf(doc, {
      marks: MARKS,
      title: "T",
      content: "alpha one\rbravo two\r\ncharlie three\ndelta four",
    });
    const strings = pdfDrawnStrings(await doc.save());
    for (const line of ["alpha one", "bravo two", "charlie three", "delta four"]) {
      expect(strings).toContain(line);
    }
  });

  it("stamps the PRELIMINARY mark on every page", async () => {
    const content = Array.from({ length: 200 }, (_, i) => `Line ${i}`).join("\n");
    const { pages, text } = await render({ content });
    expect(pages).toBeGreaterThanOrEqual(4);
    expect(count(text, PRELIMINARY_MARK)).toBe(pages);
    expect(text).toContain("Line 0");
    expect(text).toContain("Line 199");
  });

  it("stamps the AI ownership mark on every page of an unconfirmed AI draft, and on none otherwise", async () => {
    const content = Array.from({ length: 200 }, (_, i) => `Line ${i}`).join("\n");
    const pending = await render({ content, marks: { preliminary: true, aiDraftPending: true } });
    // Two per page: the diagonal watermark and the header line.
    expect(count(pending.text, AI_OWNERSHIP_WATERMARK)).toBe(pending.pages * 2);
    expect(count(pending.text, PRELIMINARY_MARK)).toBe(pending.pages);
    const confirmed = await render({ content });
    expect(count(confirmed.text, AI_OWNERSHIP_WATERMARK)).toBe(0);
  });

  it("draws no mark when the caller asks for none", async () => {
    const { text } = await render({ content: "Note", marks: { preliminary: false, aiDraftPending: false } });
    expect(text).not.toContain("PRELIMINARY");
  });

  it("strips line tags and lifts the signature block when asked", async () => {
    const { text } = await render({
      content:
        '<p style="x">First paragraph</p><br/>Second\n## SIGNATURE\nTechnician Name: hidden label\nJane Tech\nAcme Restoration\n## After',
      signatureBlock: true,
    });
    expect(text).toContain("First paragraph");
    expect(text).toContain("Second");
    expect(text).not.toContain("<p");
    expect(text).toContain("Jane Tech");
    expect(text).toContain("Acme Restoration");
    expect(text).not.toContain("hidden label");
    expect(text).toContain("After");
    // The signature is drawn after the body.
    expect(text.indexOf("Jane Tech")).toBeGreaterThan(text.indexOf("After"));
  });
});

describe("addVersionHistoryToPdf", () => {
  it("prints all 30 versions over more than one page", async () => {
    const doc = await PDFDocument.create();
    const history = Array.from({ length: 30 }, (_, i) => ({
      version: i + 1,
      action: `Edit ${i + 1}`,
      date: "2026-11-01T00:00:00Z",
      changedBy: i === 29 ? "Nguy\u1EC5n \u2192 QA" : undefined,
    }));
    await addVersionHistoryToPdf(doc, history, MARKS);
    const text = pdfDrawnText(await doc.save());
    expect(doc.getPageCount()).toBeGreaterThan(1);
    for (let i = 1; i <= 30; i++) expect(text).toContain(`Version ${i}: Edit ${i}`);
    expect(text).toContain("Changed by: Nguyen -> QA");
    expect(count(text, "Date: ")).toBe(30);
  });

  it("prints a plain note for a missing or bad date and survives odd entries", async () => {
    const doc = await PDFDocument.create();
    await addVersionHistoryToPdf(
      doc,
      [
      { version: 1, action: "Initial creation" },
      { version: 2, action: "Edit", date: "not a date" },
      null,
        "text entry",
      ],
      MARKS,
    );
    const text = pdfDrawnText(await doc.save());
    expect(count(text, "Date: not recorded")).toBe(4);
    expect(text).not.toContain("Invalid Date");
  });
});

describe("addVersionHistoryToPdf marks", () => {
  it("stamps the PRELIMINARY and AI-draft marks on every history page (RA-8775)", async () => {
    const doc = await PDFDocument.create();
    const history = Array.from({ length: 30 }, (_, i) => ({ version: i + 1, action: "Edit" }));
    await addVersionHistoryToPdf(doc, history, { preliminary: true, aiDraftPending: true });
    const text = pdfDrawnText(await doc.save());
    const pages = doc.getPageCount();
    expect(pages).toBeGreaterThan(1);
    expect(count(text, PRELIMINARY_MARK)).toBe(pages);
    expect(count(text, AI_OWNERSHIP_WATERMARK)).toBe(pages * 2);
  });
});

describe("wrapPdfText", () => {
  it("loses no character and keeps every line inside the width", async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const text = `short ${"X".repeat(400)} tail words here`;
    const lines = wrapPdfText(text, font, 10, 200);
    expect(lines.join("").replace(/ /g, "")).toBe(text.replace(/ /g, ""));
    for (const line of lines) {
      expect(font.widthOfTextAtSize(line, 10)).toBeLessThanOrEqual(200);
    }
  });
});

describe("addTextDocumentToPdf never prints stored data (round 4)", () => {
  it("refuses stored JSON itself, so no caller can print it", async () => {
    for (const content of [
      JSON.stringify({ type: "something_else", rows: [1, 2] }),
      JSON.stringify([1, 2]),
      '{"type":"restoration_inspection_report","header":{',
    ]) {
      await expect(render({ content })).rejects.toThrow(StoredDataNotPrintableError);
    }
  });

  it("control: text that merely opens with a brace or bracket still prints", async () => {
    const { text } = await render({ content: "{draft} Moisture found. [Draft] Wet hallway." });
    expect(text).toContain("{draft} Moisture found. [Draft] Wet hallway.");
  });
});

describe("isStructuredReportDocument", () => {
  it("is true only for a JSON object", () => {
    expect(
      isStructuredReportDocument(
        JSON.stringify({ type: "restoration_inspection_report", header: {} }),
      ),
    ).toBe(true);
    expect(isStructuredReportDocument("  {\"a\":1}  ")).toBe(true);
    expect(isStructuredReportDocument("## Heading\n{not json")).toBe(false);
    expect(isStructuredReportDocument("{curly} text that is not JSON")).toBe(false);
    expect(isStructuredReportDocument("")).toBe(false);
    expect(isStructuredReportDocument(null)).toBe(false);
  });

  it("a JSON array and JSON cut short are stored data too, never printable text", () => {
    expect(isStructuredReportDocument('[{"type":"restoration_inspection_report"}]')).toBe(true);
    expect(isStructuredReportDocument('  [ "a", "b" ]')).toBe(true);
    expect(isStructuredReportDocument("[]")).toBe(true);
    expect(isStructuredReportDocument('{"type":"restoration_inspection_report","header":{')).toBe(true);
    expect(isStructuredReportDocument('[{"type":"restoration_')).toBe(true);
    expect(isStructuredReportDocument("{ }")).toBe(true);
    // Control: text that only opens with a bracket or brace stays text.
    expect(isStructuredReportDocument("[Draft] Moisture found in the hallway.")).toBe(false);
    expect(isStructuredReportDocument("{draft} Moisture found in the hallway.")).toBe(false);
  });
});
