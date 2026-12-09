/**
 * RA-8775: the one text-to-PDF renderer for the report text documents
 * (inspection report, scope of works, cost estimation, version history).
 *
 * Before this file each of four routes had its own `addDocumentToPDF`. One
 * cut every line at 80 characters, two failed on any character outside the
 * font, and only the first page carried the PRELIMINARY mark. The rules now
 * live here once:
 *
 *   - every string is cleaned by `pdfSafeText` before it is measured or drawn;
 *   - every line wraps by measured width, and a word wider than the line is
 *     split, so no text is cut;
 *   - every page this renderer opens carries the marks, and the package
 *     stamps the same PRELIMINARY mark on the pages other drawers append
 *     (RA-9004);
 *   - a list runs over as many pages as it needs.
 *
 * `lib/reports/__tests__/one-text-pdf-renderer.test.ts` fails if a route
 * under app/api/reports grows its own copy again.
 */
import {
  PDFDocument,
  rgb,
  StandardFonts,
  type PDFFont,
  type PDFPage,
  type RGB,
} from "pdf-lib";
import { AI_OWNERSHIP_WATERMARK } from "@/lib/reports/ai-ownership";
import { drawAiOwnershipWatermark } from "@/lib/reports/ai-ownership-watermark";
import { pdfSafeLine, pdfSafeText } from "@/lib/reports/pdf-safe-text";

export const PRELIMINARY_MARK =
  "PRELIMINARY ASSESSMENT \u2014 NOT FINAL ESTIMATE";

/** Shown instead of a report that is stored as structured data, not text. */
export const STRUCTURED_REPORT_NOT_PRINTED =
  "This document is saved in the structured format, which this export cannot print yet. Open the report on the report page to read or print it.";

/**
 * Thrown by addTextDocumentToPdf when it is handed stored data (JSON) instead
 * of text. The renderer itself refuses, so no caller can print raw data; a
 * route checks isStructuredReportDocument first and answers 422 with
 * STRUCTURED_REPORT_NOT_PRINTED.
 */
export class StoredDataNotPrintableError extends Error {
  constructor(title: string) {
    super(`${title}: ${STRUCTURED_REPORT_NOT_PRINTED}`);
    this.name = "StoredDataNotPrintableError";
  }
}

const A4: [number, number] = [595.28, 841.89];
const MARGIN = 50;
const BOTTOM = 60;
const BODY_SIZE = 10;
const LINE_HEIGHT = 15;
const HEADER_COLOUR = rgb(0.0, 0.63, 0.8);
// RA-9004: solid dark red. The earlier pale grey at 0.3 could not be read.
const MARK_COLOUR = rgb(0.7, 0.1, 0.1);
const INK = rgb(0, 0, 0);

/**
 * True when stored report content is JSON (the Basic and Enhanced formats, or
 * any other stored data), which must never be printed as text. The one owner
 * of this test: the PDF renderer and the text routes all call it.
 *
 * Caught: a JSON object or array, and JSON cut short (it opens the way JSON
 * does but does not parse). Left as text: words that only open with a
 * bracket or brace, such as "[Draft] Wet hallway" or "{draft} ...".
 */
export function isStructuredReportDocument(
  content: string | null | undefined,
): boolean {
  const text = (content ?? "").trim();
  if (!text.startsWith("{") && !text.startsWith("[")) return false;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null) return true;
  } catch {
    // Not valid JSON: decide by how it opens.
  }
  return text.startsWith("{")
    ? /^\{\s*("|\}|$)/.test(text)
    : /^\[\s*("|\{|\[|\]|-?\d|$)/.test(text);
}

/**
 * Split cleaned text into lines no wider than `maxWidth`. A single word wider
 * than the line is split by character. No character is dropped.
 */
export function wrapPdfText(
  text: string,
  font: PDFFont,
  size: number,
  maxWidth: number,
): string[] {
  const lines: string[] = [];
  let current = "";
  const fits = (candidate: string) =>
    font.widthOfTextAtSize(candidate, size) <= maxWidth;

  for (const word of text.split(/ +/).filter(Boolean)) {
    const joined = current ? `${current} ${word}` : word;
    if (fits(joined)) {
      current = joined;
      continue;
    }
    if (current) lines.push(current);
    current = "";
    // The word alone may still be too wide: split it by character.
    let piece = "";
    for (const ch of word) {
      if (piece && !fits(piece + ch)) {
        lines.push(piece);
        piece = ch;
      } else {
        piece += ch;
      }
    }
    current = piece;
  }
  if (current) lines.push(current);
  return lines;
}

/**
 * The marks stamped at the top of every page the text renderer draws. Every
 * caller states them; there is no default, so no page can be drawn without a
 * decision about its marks (RA-8775).
 */
export interface PageMarks {
  /** The PRELIMINARY ASSESSMENT mark. */
  preliminary: boolean;
  /** The AI ownership mark (an unconfirmed AI draft). */
  aiDraftPending: boolean;
}

interface DrawOptions {
  font?: PDFFont;
  size?: number;
  colour?: RGB;
  lineHeight?: number;
  indent?: number;
  /** Drawn before the first line only; later lines are indented to match. */
  bullet?: string;
  /** Right edge alignment inside a block of this width at the right margin. */
  rightBlockWidth?: number;
}

/**
 * The one drawing of the PRELIMINARY mark: in the top margin of the page, at
 * the same distance from the top on portrait and landscape pages, above the
 * page heading.
 */
function drawPreliminaryMark(page: PDFPage, bold: PDFFont): void {
  page.drawText(PRELIMINARY_MARK, {
    x: MARGIN,
    y: page.getSize().height - 24,
    size: 12,
    font: bold,
    color: MARK_COLOUR,
  });
}

/**
 * RA-9004: stamp the PRELIMINARY mark on every page from `firstPage` (counted
 * from 0) to the end. For pages this renderer did not draw, such as floor
 * plans, photographs and signed forms. It throws rather than return a PDF with
 * an unmarked page.
 */
export async function stampPreliminaryMark(
  pdfBytes: Uint8Array,
  firstPage: number,
): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.load(pdfBytes);
  const pages = pdfDoc.getPages().slice(firstPage);
  if (pages.length === 0) return pdfBytes;
  const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  for (const page of pages) drawPreliminaryMark(page, bold);
  return pdfDoc.save();
}

/** A cursor that opens pages as needed and stamps the marks on each one. */
class Flow {
  page!: PDFPage;
  y = 0;
  readonly width = A4[0];
  readonly height = A4[1];

  constructor(
    private readonly pdfDoc: PDFDocument,
    readonly font: PDFFont,
    readonly bold: PDFFont,
    private readonly marks: PageMarks,
  ) {
    this.newPage(true);
  }

  newPage(first = false): void {
    this.page = this.pdfDoc.addPage(A4);
    let top = this.height - (first ? 60 : 50);
    if (this.marks.preliminary) {
      drawPreliminaryMark(this.page, this.bold);
      top = Math.min(top, this.height - 60);
    }
    if (this.marks.aiDraftPending) {
      drawAiOwnershipWatermark(this.page, this.bold);
      this.page.drawText(AI_OWNERSHIP_WATERMARK, {
        x: MARGIN,
        y: this.height - 45,
        size: 8,
        font: this.bold,
        color: rgb(0.7, 0.2, 0.2),
        opacity: 0.55,
      });
      top = Math.min(top, this.height - 70);
    }
    this.y = top;
  }

  /** Open a new page when fewer than `needed` points remain. */
  ensure(needed: number): void {
    if (this.y - needed < BOTTOM) this.newPage();
  }

  gap(points: number): void {
    this.y -= points;
  }

  /** Clean, wrap and draw one logical line of text. */
  draw(value: unknown, options: DrawOptions = {}): void {
    const font = options.font ?? this.font;
    const size = options.size ?? BODY_SIZE;
    const lineHeight = options.lineHeight ?? LINE_HEIGHT;
    const indent = options.indent ?? 0;
    const bullet = options.bullet ?? "";
    const bulletWidth = bullet ? font.widthOfTextAtSize(bullet, size) : 0;
    const blockWidth =
      options.rightBlockWidth ?? this.width - MARGIN * 2 - indent;
    const lines = wrapPdfText(
      pdfSafeLine(value),
      font,
      size,
      blockWidth - bulletWidth,
    );
    lines.forEach((line, index) => {
      this.ensure(lineHeight);
      let x = MARGIN + indent + bulletWidth;
      if (options.rightBlockWidth) {
        x = this.width - MARGIN - font.widthOfTextAtSize(line, size);
      }
      if (bullet && index === 0) {
        this.page.drawText(bullet, {
          x: MARGIN + indent,
          y: this.y,
          size,
          font,
          color: options.colour ?? INK,
        });
      }
      this.page.drawText(line, {
        x,
        y: this.y,
        size,
        font,
        color: options.colour ?? INK,
      });
      this.y -= lineHeight;
    });
  }
}

async function openFlow(
  pdfDoc: PDFDocument,
  marks: PageMarks,
): Promise<Flow> {
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  return new Flow(pdfDoc, font, bold, marks);
}

/** The inspection report keeps simple HTML line tags in its stored text. */
function stripLineTags(content: string): string {
  return content
    .replace(/<p[^>]*>/gi, "")
    .replace(/<\/p>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<div[^>]*>/gi, "")
    .replace(/<\/div>/gi, "\n")
    .replace(/style="[^"]*"/gi, "");
}

const SIGNATURE_SECTION = /##\s*SIGNATURE[\s\S]*?(?=##|$)/i;

function takeSignatureLines(content: string): {
  body: string;
  signature: string[];
} {
  const match = content.match(SIGNATURE_SECTION);
  if (!match) return { body: content, signature: [] };
  const signature = match[0]
    .replace(/##\s*SIGNATURE/gi, "")
    .split("\n")
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 &&
        !/^(Technician Name|Date|Position|Company):/i.test(line) &&
        !/^[-\u2022]/.test(line) &&
        !/^<[^>]+>/.test(line),
    );
  return { body: content.replace(SIGNATURE_SECTION, ""), signature };
}

export interface TextDocumentOptions {
  title: string;
  content: string;
  /** Lines printed under the title (claim reference, date, version). */
  metaLines?: string[];
  /** The marks stamped on every page of this document. */
  marks: PageMarks;
  /** Lift a "## SIGNATURE" section into a right-aligned block at the end. */
  signatureBlock?: boolean;
}

/**
 * Add one text document to the PDF, starting on a new page. Understands the
 * light markdown the generated documents use: `#` headings, a whole line in
 * `**bold**`, and `- ` bullets.
 */
export async function addTextDocumentToPdf(
  pdfDoc: PDFDocument,
  options: TextDocumentOptions,
): Promise<void> {
  if (isStructuredReportDocument(options.content)) {
    throw new StoredDataNotPrintableError(options.title);
  }
  const flow = await openFlow(pdfDoc, options.marks);

  flow.draw(options.title, {
    font: flow.bold,
    size: 18,
    colour: HEADER_COLOUR,
    lineHeight: 24,
  });
  flow.gap(6);
  for (const meta of options.metaLines ?? []) flow.draw(meta);
  if (options.metaLines?.length) flow.gap(20);

  let content = stripLineTags(pdfSafeText(options.content));
  let signature: string[] = [];
  if (options.signatureBlock) {
    ({ body: content, signature } = takeSignatureLines(content));
  }

  for (const rawLine of content.split("\n")) {
    const line = rawLine.trim();
    const heading = line.match(/^(#{1,6})\s*(.*)$/);
    if (heading && heading[2]) {
      const level = heading[1].length;
      const size = level === 1 ? 16 : level === 2 ? 14 : 12;
      flow.gap(level === 1 ? 10 : 5);
      flow.ensure(size + 30);
      flow.draw(heading[2], {
        font: flow.bold,
        size,
        colour: level <= 2 ? HEADER_COLOUR : INK,
        lineHeight: size + 6,
      });
    } else if (line.length > 4 && line.startsWith("**") && line.endsWith("**")) {
      flow.draw(line.replace(/\*\*/g, "").trim(), { font: flow.bold });
    } else if (/^[-*\u2022]\s+/.test(line)) {
      flow.draw(line.replace(/^[-*\u2022]\s+/, ""), { bullet: "\u2022 " });
    } else if (line) {
      flow.draw(line);
    } else {
      flow.gap(LINE_HEIGHT / 2);
    }
  }

  if (signature.length > 0) {
    flow.ensure(50 + LINE_HEIGHT);
    flow.gap(30);
    flow.page.drawLine({
      start: { x: MARGIN, y: flow.y },
      end: { x: flow.width - MARGIN, y: flow.y },
      thickness: 0.5,
      color: rgb(0.7, 0.7, 0.7),
    });
    flow.gap(20);
    for (const line of signature) {
      flow.draw(line, { rightBlockWidth: 200, colour: rgb(0.1, 0.1, 0.1) });
    }
  }
}

function historyField(entry: unknown, key: string): unknown {
  return entry && typeof entry === "object"
    ? (entry as Record<string, unknown>)[key]
    : undefined;
}

/**
 * Add the version history, over as many pages as it needs. An entry is never
 * split from its own date line.
 */
export async function addVersionHistoryToPdf(
  pdfDoc: PDFDocument,
  versionHistory: unknown[],
  marks: PageMarks,
): Promise<void> {
  const flow = await openFlow(pdfDoc, marks);
  flow.draw("Version History", {
    font: flow.bold,
    size: 18,
    colour: HEADER_COLOUR,
    lineHeight: 24,
  });
  flow.gap(6);

  for (const entry of versionHistory) {
    flow.ensure(70);
    const version = historyField(entry, "version") ?? "?";
    const action = historyField(entry, "action") ?? "Change";
    flow.draw(`Version ${String(version)}: ${String(action)}`, {
      font: flow.bold,
      size: 12,
      lineHeight: 20,
    });
    const rawDate = historyField(entry, "date");
    const date = new Date(rawDate as string | number | Date);
    flow.draw(
      rawDate && !Number.isNaN(date.getTime())
        ? `Date: ${date.toLocaleString("en-AU")}`
        : "Date: not recorded",
      { lineHeight: 20 },
    );
    const changedBy = historyField(entry, "changedBy");
    if (changedBy) flow.draw(`Changed by: ${String(changedBy)}`, { lineHeight: 20 });
    flow.gap(10);
  }
}

/** The three lines the single-document downloads print under the title. */
export function reportMetaLines(report: {
  claimReferenceNumber?: string | null;
  reportNumber?: string | null;
  reportVersion?: number | null;
}): string[] {
  return [
    `Claim Reference: ${report.claimReferenceNumber || report.reportNumber || "N/A"}`,
    `Date Generated: ${new Date().toLocaleString("en-AU")}`,
    `Version: ${report.reportVersion || 1}`,
  ];
}
