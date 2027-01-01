/**
 * Dispute Defence Pack PDF Generator
 *
 * Generates a professionally formatted PDF containing all evidence for a
 * completed inspection with IICRC S500:2021 citations. Used when an insurer
 * disputes a claim and the contractor needs a single consolidated evidence pack.
 *
 * Follows existing pdf-lib patterns from generate-enhanced-report-pdf.ts.
 */

import { ownsRecord } from "@/lib/auth/own-records";
import { matchEstimate, type LineMatch } from "@/lib/estimate-scope-match";
import { pdfText } from "@/lib/pdf-text";
import {
  PDFDocument,
  rgb,
  StandardFonts,
  PDFFont,
  PDFPage,
  RGB,
} from "pdf-lib";
import { PrismaClient } from "@prisma/client";
import { resolveAreaSqm } from "@/lib/units";
import { computeGstCents, getGstTreatment, type GstTreatment } from "@/lib/gst-rules";

// ── Brand colours ──────────────────────────────────────────────────────────────
const NAVY = rgb(0.11, 0.18, 0.28); // #1C2E47
const WARM_ACCENT = rgb(0.54, 0.42, 0.31); // #8A6B4E
const LIGHT_ACCENT = rgb(0.83, 0.65, 0.45); // #D4A574
const TEXT_COLOR = rgb(0.1, 0.1, 0.1);
const SECONDARY = rgb(0.4, 0.4, 0.4);
const LIGHT_GRAY = rgb(0.95, 0.95, 0.95);
const WHITE = rgb(1, 1, 1);
const DIVIDER = rgb(0.8, 0.8, 0.8);
const GREEN = rgb(0.13, 0.55, 0.13);
const RED = rgb(0.7, 0.15, 0.15);
const _AMBER = rgb(0.8, 0.6, 0.0);

// ── Page constants ─────────────────────────────────────────────────────────────
const PAGE_W = 595; // A4 width
const PAGE_H = 842; // A4 height
const MARGIN = 50;
const LINE_HEIGHT = 14;
const CONTENT_WIDTH = PAGE_W - MARGIN * 2;

// ── Types ──────────────────────────────────────────────────────────────────────
interface DisputePackData {
  /** False for a reader who may not see prices: the pack leaves them out. */
  prices: boolean;
  gstTreatment: GstTreatment;
  inspection: {
    id: string;
    inspectionNumber: string;
    propertyAddress: string;
    propertyPostcode: string;
    technicianName: string | null;
    inspectionDate: Date | null;
    status: string;
    createdAt: Date;
    submittedAt: Date | null;
    processedAt: Date | null;
  };
  classifications: {
    category: string;
    class: string;
    justification: string;
    standardReference: string;
    confidence: number | null;
  }[];
  affectedAreas: {
    roomZoneId: string;
    affectedAreaSqm: number | null;
    affectedSquareFootage: number;
    waterSource: string;
    timeSinceLoss: number | null;
    category: string | null;
    class: string | null;
    description: string | null;
  }[];
  moistureReadings: {
    location: string;
    surfaceType: string;
    moistureLevel: number;
    depth: string;
    notes: string | null;
    recordedAt: Date;
  }[];
  scopeItems: {
    id: string;
    itemType: string;
    description: string;
    quantity: number | null;
    unit: string | null;
    justification: string | null;
    isSelected: boolean;
    updatedAt: Date;
  }[];
  costEstimates: {
    scopeItemId: string | null;
    category: string;
    description: string;
    quantity: number;
    unit: string;
    rate: number;
    subtotal: number;
    contingency: number | null;
    total: number;
    lineKind?: string | null;
    createdAt: Date;
  }[];
  evidenceItems: {
    evidenceClass: string;
    title: string;
    description: string | null;
    capturedByName: string;
    capturedAt: Date;
    // RA-7090 round 2 (MUST-FIX 1): the SERVER receipt time. capturedAt may
    // come from a client-signed manifest, so the pack shows BOTH — a signed
    // capture time is a claim made by the device, whereas createdAt is when
    // this system actually received the bytes.
    createdAt: Date;
    capturedLat: number | null;
    capturedLng: number | null;
    hashSha256: string | null;
    structuredData: string | null;
  }[];
}

// ── Helpers ────────────────────────────────────────────────────────────────────

/** Text as the pack's fonts can draw it. */
const sanitize = (text: string | null | undefined): string => pdfText(text ?? "").text;

/** Said beside text that these fonts can't draw in full, so nobody takes it for the whole. */
const NOT_WHOLE = "Some characters here can't be shown in this file";
const allWhole = (...texts: Array<string | null | undefined>) =>
  texts.every((text) => pdfText(text ?? "").whole);

/** Format date to Australian locale */
function fmtDate(d: Date | string | null | undefined): string {
  if (!d) return "N/A";
  const date = typeof d === "string" ? new Date(d) : d;
  return date.toLocaleDateString("en-AU", {
    day: "2-digit",
    month: "long",
    year: "numeric",
    timeZone: "Australia/Sydney",
  });
}

/** Format date with time */
/**
 * RA-7090 (MUST-FIX 1 / round-4 MUST-FIX A): the server receipt time, as a
 * SECOND-LINE fragment for the Timestamp column — returns null when there is
 * nothing to distinguish.
 *
 * On a signed record `capturedAt` is derived from the client's manifest, so
 * it is a claim by the device; `createdAt` is a server default and cannot be
 * backdated by a signer. Round 3 returned a single composed string with a
 * newline, which sanitize() flattened and the 80pt column then truncated
 * away — the receipt time never rendered. It is now drawn on its own line,
 * so it survives to the page.
 */
export function receiptTimeFragment(item: {
  capturedAt: Date | string | null | undefined;
  createdAt?: Date | string | null;
}): string | null {
  if (!item.createdAt) return null;
  const received = fmtDateTime(item.createdAt);
  if (received === fmtDateTime(item.capturedAt)) return null;
  return `Rec: ${received}`;
}

function fmtDateTime(d: Date | string | null | undefined): string {
  if (!d) return "N/A";
  const date = typeof d === "string" ? new Date(d) : d;
  return date.toLocaleDateString("en-AU", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "Australia/Sydney",
  });
}

/** Format currency (AUD) */
function fmtCurrency(n: number): string {
  return `$${n.toLocaleString("en-AU", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** A rate with every part of a cent it has: quantity times what is printed is the line's total. */
function fmtRate(n: number): string {
  return `$${n.toLocaleString("en-AU", { minimumFractionDigits: 2, maximumFractionDigits: 8 })}`;
}

/** First 8 chars of a SHA-256 hash or "N/A" */
function shortHash(hash: string | null | undefined): string {
  if (!hash) return "N/A";
  return hash.substring(0, 8);
}

/** Map evidence class enum to human label */
function evidenceClassLabel(cls: string): string {
  const labels: Record<string, string> = {
    MOISTURE_READING: "Moisture Reading",
    THERMAL_IMAGE: "Thermal Image",
    AMBIENT_ENVIRONMENTAL: "Environmental",
    PHOTO_DAMAGE: "Damage Photo",
    PHOTO_EQUIPMENT: "Equipment Photo",
    PHOTO_PROGRESS: "Progress Photo",
    PHOTO_COMPLETION: "Completion Photo",
    VIDEO_WALKTHROUGH: "Video Walkthrough",
    FLOOR_PLAN: "Floor Plan",
    SCOPE_DOCUMENT: "Scope Document",
    LAB_RESULT: "Lab Result",
    AUTHORITY_FORM: "Authority Form",
    EQUIPMENT_LOG: "Equipment Log",
    TECHNICIAN_NOTE: "Technician Note",
    VOICE_MEMO: "Voice Memo",
  };
  return labels[cls] ?? cls;
}

/** S500 section reference for evidence class */
function s500SectionForEvidenceClass(cls: string): string {
  const refs: Record<string, string> = {
    MOISTURE_READING: "IICRC S500:2021 \u00A77.2",
    THERMAL_IMAGE: "IICRC S500:2021 \u00A77.3",
    AMBIENT_ENVIRONMENTAL: "IICRC S500:2021 \u00A77.1",
    PHOTO_DAMAGE: "IICRC S500:2021 \u00A710.2",
    PHOTO_EQUIPMENT: "IICRC S500:2021 \u00A712.4",
    PHOTO_PROGRESS: "IICRC S500:2021 \u00A710.3",
    PHOTO_COMPLETION: "IICRC S500:2021 \u00A710.4",
    VIDEO_WALKTHROUGH: "IICRC S500:2021 \u00A710.2",
    FLOOR_PLAN: "IICRC S500:2021 \u00A710.1",
    SCOPE_DOCUMENT: "IICRC S500:2021 \u00A711.1",
    LAB_RESULT: "IICRC S500:2021 \u00A78.5",
    AUTHORITY_FORM: "IICRC S500:2021 \u00A79.1",
    EQUIPMENT_LOG: "IICRC S500:2021 \u00A712.3",
    TECHNICIAN_NOTE: "IICRC S500:2021 \u00A710.5",
    VOICE_MEMO: "IICRC S500:2021 \u00A710.5",
  };
  return refs[cls] ?? "IICRC S500:2021";
}

/** Moisture standard target for a surface type */
function moistureTarget(surfaceType: string): number {
  const targets: Record<string, number> = {
    drywall: 12,
    wood: 14,
    carpet: 12,
    concrete: 14,
    tile: 10,
    plaster: 12,
    hardwood: 12,
    laminate: 12,
  };
  return targets[surfaceType.toLowerCase()] ?? 15;
}

/** Format GPS coords or "N/A" */
function fmtGps(lat: number | null, lng: number | null): string {
  if (lat == null || lng == null) return "N/A";
  return `${lat.toFixed(6)}, ${lng.toFixed(6)}`;
}

// ── PDF Drawing Context ────────────────────────────────────────────────────────

class PDFWriter {
  private pdfDoc: PDFDocument;
  private currentPage: PDFPage;
  private y: number;
  private helvetica!: PDFFont;
  private helveticaBold!: PDFFont;

  constructor(pdfDoc: PDFDocument) {
    this.pdfDoc = pdfDoc;
    this.currentPage = pdfDoc.addPage([PAGE_W, PAGE_H]);
    this.y = PAGE_H - MARGIN;
  }

  async init(): Promise<void> {
    this.helvetica = await this.pdfDoc.embedFont(StandardFonts.Helvetica);
    this.helveticaBold = await this.pdfDoc.embedFont(
      StandardFonts.HelveticaBold,
    );
  }

  /** Add new page and reset cursor */
  newPage(): void {
    this.currentPage = this.pdfDoc.addPage([PAGE_W, PAGE_H]);
    this.y = PAGE_H - MARGIN;
    this.drawFooter();
  }

  /** Check if we need a new page; if so, add one */
  ensureSpace(needed: number): void {
    if (this.y - needed < MARGIN + 30) {
      this.newPage();
    }
  }

  /** Draw page footer with branding */
  private drawFooter(): void {
    this.currentPage.drawLine({
      start: { x: MARGIN, y: 35 },
      end: { x: PAGE_W - MARGIN, y: 35 },
      thickness: 0.5,
      color: DIVIDER,
    });
    this.currentPage.drawText("RestoreAssist Dispute Defence Pack", {
      x: MARGIN,
      y: 22,
      size: 7,
      font: this.helvetica,
      color: SECONDARY,
    });
    const pageNum = this.pdfDoc.getPageCount();
    const pageText = `Page ${pageNum}`;
    const pageTextWidth = this.helvetica.widthOfTextAtSize(pageText, 7);
    this.currentPage.drawText(pageText, {
      x: PAGE_W - MARGIN - pageTextWidth,
      y: 22,
      size: 7,
      font: this.helvetica,
      color: SECONDARY,
    });
  }

  /** Draw text at current y position with word-wrap */
  drawText(
    text: string,
    opts: {
      x?: number;
      size?: number;
      font?: PDFFont;
      color?: RGB;
      maxWidth?: number;
    } = {},
  ): void {
    const x = opts.x ?? MARGIN;
    const size = opts.size ?? 9;
    const font = opts.font ?? this.helvetica;
    const color = opts.color ?? TEXT_COLOR;
    const maxWidth = opts.maxWidth ?? CONTENT_WIDTH;

    const safe = sanitize(text);
    if (!safe) return;

    for (const line of this.linesOf(safe, maxWidth, size, font)) {
      this.ensureSpace(LINE_HEIGHT);
      this.currentPage.drawText(line, { x, y: this.y, size, font, color });
      this.y -= LINE_HEIGHT;
    }
  }

  /** Draw a section heading */
  heading(text: string): void {
    this.ensureSpace(40);
    this.y -= 10;
    this.currentPage.drawRectangle({
      x: MARGIN,
      y: this.y - 4,
      width: CONTENT_WIDTH,
      height: 20,
      color: NAVY,
    });
    this.currentPage.drawText(sanitize(text).toUpperCase(), {
      x: MARGIN + 8,
      y: this.y,
      size: 10,
      font: this.helveticaBold,
      color: WHITE,
    });
    this.y -= 28;
  }

  /** Draw a sub-heading */
  subHeading(text: string): void {
    this.ensureSpace(24);
    this.y -= 6;
    this.currentPage.drawText(sanitize(text), {
      x: MARGIN,
      y: this.y,
      size: 10,
      font: this.helveticaBold,
      color: NAVY,
    });
    this.y -= 16;
  }

  /** Draw a simple table header row */
  tableHeaderRow(columns: { label: string; x: number; width: number }[]): void {
    this.ensureSpace(20);
    this.currentPage.drawRectangle({
      x: MARGIN,
      y: this.y - 4,
      width: CONTENT_WIDTH,
      height: 16,
      color: LIGHT_GRAY,
    });
    for (const col of columns) {
      this.currentPage.drawText(sanitize(col.label), {
        x: col.x,
        y: this.y,
        size: 7,
        font: this.helveticaBold,
        color: NAVY,
      });
    }
    this.y -= 18;
  }

  /** Truncate text to fit a column at a given size, with an ellipsis. */
  private fitToWidth(
    text: string,
    width: number,
    size: number,
    font: PDFFont,
  ): string {
    const cellText = sanitize(text);
    let display = cellText;
    while (display.length > 0 && font.widthOfTextAtSize(display, size) > width) {
      display = display.slice(0, -1);
    }
    if (display.length < cellText.length && display.length > 3) {
      display = display.slice(0, -3) + "...";
    }
    return display;
  }

  /**
   * Draw a table data row.
   *
   * RA-7090 round 4 (MUST-FIX A): a cell may carry a `sub` fragment, drawn on
   * a SECOND line at 6pt beneath the main value. Round 3 tried to pack the
   * server receipt time into the main cell as "captured\nRec: received", but
   * sanitize() collapses the newline to a space and the composed string
   * (142.6pt at 7pt Helvetica) was then truncated to the 80pt Timestamp
   * column — so the receipt time never reached the page at all, while the
   * legend told the reader to look for it. A second line keeps both times
   * visible without stealing width from Description.
   */
  tableRow(
    cells: {
      text: string;
      x: number;
      width: number;
      color?: RGB;
      sub?: string | null;
    }[],
    opts?: { bold?: boolean },
  ): void {
    const hasSub = cells.some((c) => c.sub);
    this.ensureSpace(hasSub ? 24 : 16);
    const font = opts?.bold ? this.helveticaBold : this.helvetica;
    for (const cell of cells) {
      this.currentPage.drawText(
        this.fitToWidth(cell.text, cell.width, 7, font),
        {
          x: cell.x,
          y: this.y,
          size: 7,
          font,
          color: cell.color ?? TEXT_COLOR,
        },
      );
    }
    if (hasSub) {
      for (const cell of cells) {
        if (!cell.sub) continue;
        this.currentPage.drawText(
          this.fitToWidth(cell.sub, cell.width, 6, this.helvetica),
          {
            x: cell.x,
            y: this.y - 7.5,
            size: 6,
            font: this.helvetica,
            color: SECONDARY,
          },
        );
      }
    }
    this.y -= hasSub ? 22 : 14;
  }

  /** A cell's text as the lines it takes, breaking a word too long for one. */
  private linesOf(text: string, width: number, size: number, font: PDFFont): string[] {
    const fits = (t: string) => font.widthOfTextAtSize(t, size) <= width;
    const lines: string[] = [];
    let line = "";
    for (let word of sanitize(text).split(" ")) {
      if (!word) continue;
      if (line && !fits(`${line} ${word}`)) {
        lines.push(line);
        line = "";
      }
      for (;;) {
        // The most of the word that fits, found by halving: a long run with no
        // spaces in it would otherwise be measured once for every letter.
        let past = 1;
        while (past < word.length && fits(word.slice(0, past))) past *= 2;
        past = Math.min(past, word.length);
        if (past === word.length && fits(word)) break;
        let end = Math.max(1, Math.floor(past / 2));
        while (past - end > 1) {
          const middle = Math.floor((end + past) / 2);
          if (fits(word.slice(0, middle))) end = middle;
          else past = middle;
        }
        if (end >= word.length) break;
        lines.push(word.slice(0, end));
        word = word.slice(end);
      }
      line = line ? `${line} ${word}` : word;
    }
    if (line) lines.push(line);
    return lines;
  }

  /**
   * Draw a table row in full: a cell too long for its column goes on below. A
   * row that reaches the foot of the page carries on under the headings on the
   * next. `note` goes beneath the first cell.
   */
  wrappedRow(
    columns: { label: string; x: number; width: number }[],
    texts: string[],
    note: string | null,
  ): void {
    const cells = columns.map((col, i) => this.linesOf(texts[i], col.width, 7, this.helvetica));
    const noteLines = note ? this.linesOf(note, columns[0].width, 6, this.helvetica) : [];
    const height = Math.max(cells[0].length + noteLines.length, ...cells.map((lines) => lines.length));
    for (let i = 0; i < height; i += 1) {
      // The first lines of a row stay together.
      if (this.y - (i === 0 ? Math.min(height, 3) * 9 : 9) < MARGIN + 30) {
        this.newPage();
        this.tableHeaderRow(columns);
      }
      cells.forEach((lines, c) => {
        if (lines[i]) {
          this.currentPage.drawText(lines[i], {
            x: columns[c].x, y: this.y, size: 7, font: this.helvetica, color: TEXT_COLOR,
          });
        }
      });
      const noteLine = noteLines[i - cells[0].length];
      if (noteLine) {
        this.currentPage.drawText(noteLine, {
          x: columns[0].x, y: this.y, size: 6, font: this.helvetica, color: RED,
        });
      }
      this.y -= 9;
    }
    this.y -= 5;
  }

  /** Draw a key-value pair */
  kvPair(key: string, value: string, opts?: { x?: number }): void {
    const x = opts?.x ?? MARGIN;
    this.ensureSpace(LINE_HEIGHT);
    const keyStr = sanitize(key) + ": ";
    const keyWidth = this.helveticaBold.widthOfTextAtSize(keyStr, 9);
    this.currentPage.drawText(keyStr, {
      x,
      y: this.y,
      size: 9,
      font: this.helveticaBold,
      color: TEXT_COLOR,
    });
    this.currentPage.drawText(sanitize(value), {
      x: x + keyWidth,
      y: this.y,
      size: 9,
      font: this.helvetica,
      color: TEXT_COLOR,
    });
    this.y -= LINE_HEIGHT + 2;
  }

  /** Skip vertical space */
  skip(pts: number): void {
    this.y -= pts;
  }

  /** Draw a horizontal rule */
  hr(): void {
    this.ensureSpace(8);
    this.currentPage.drawLine({
      start: { x: MARGIN, y: this.y },
      end: { x: PAGE_W - MARGIN, y: this.y },
      thickness: 0.5,
      color: DIVIDER,
    });
    this.y -= 8;
  }

  /** Current y position getter */
  getY(): number {
    return this.y;
  }

  /** Current page getter */
  getPage(): PDFPage {
    return this.currentPage;
  }

  /** Font getters */
  getBoldFont(): PDFFont {
    return this.helveticaBold;
  }

  getFont(): PDFFont {
    return this.helvetica;
  }
}

// ── Main Generation Function ───────────────────────────────────────────────────

/**
 * RA-7001 — Affected-area summary in canonical m². Exported as a pure,
 * testable seam so the dispute-pack PDF's unit rendering can be asserted
 * without generating a full PDF. Legacy sq-ft rows are converted via
 * resolveAreaSqm.
 */
export function formatAffectedAreaSummary(
  areas: Array<{
    roomZoneId: string;
    affectedAreaSqm: number | null;
    affectedSquareFootage: number;
    waterSource: string;
    category: string | null;
    class: string | null;
  }>,
): { total: string; lines: string[] } {
  const totalSqm = areas.reduce((sum, a) => sum + resolveAreaSqm(a), 0);
  return {
    total: `${totalSqm.toFixed(1)} m²`,
    lines: areas.map(
      (area) =>
        `- ${area.roomZoneId}: ${resolveAreaSqm(area).toFixed(1)} m² | Source: ${area.waterSource}${area.category ? ` | Cat ${area.category}` : ""}${area.class ? ` / Class ${area.class}` : ""}`,
    ),
  };
}

export async function generateDisputePack(
  inspectionId: string,
  userId: string,
  prisma: PrismaClient,
  { prices }: { prices: boolean },
): Promise<Uint8Array> {
  // ── Fetch all data in a single query with select ─────────────────────────
  const inspection = await prisma.inspection.findUnique({
    where: { id: inspectionId },
    select: {
      id: true,
      inspectionNumber: true,
      propertyAddress: true,
      propertyPostcode: true,
      technicianName: true,
      inspectionDate: true,
      status: true,
      createdAt: true,
      submittedAt: true,
      processedAt: true,
      userId: true,
      user: {
        select: {
          organization: { select: { country: true } },
        },
      },
      classifications: {
        select: {
          category: true,
          class: true,
          justification: true,
          standardReference: true,
          confidence: true,
        },
        orderBy: { createdAt: "desc" as const },
        take: 10,
      },
      affectedAreas: {
        select: {
          roomZoneId: true,
          affectedAreaSqm: true,
          affectedSquareFootage: true,
          waterSource: true,
          timeSinceLoss: true,
          category: true,
          class: true,
          description: true,
        },
      },
      moistureReadings: {
        select: {
          location: true,
          surfaceType: true,
          moistureLevel: true,
          depth: true,
          notes: true,
          recordedAt: true,
        },
        orderBy: { recordedAt: "asc" as const },
      },
      scopeItems: {
        select: {
          id: true,
          itemType: true,
          description: true,
          quantity: true,
          unit: true,
          justification: true,
          isSelected: true,
          updatedAt: true,
        },
        where: { isSelected: true },
      },
      costEstimates: {
        select: {
          scopeItemId: true,
          category: true,
          description: true,
          quantity: true,
          unit: true,
          rate: true,
          subtotal: true,
          contingency: true,
          total: true,
          lineKind: true,
          createdAt: true,
        },
        orderBy: { category: "asc" as const },
      },
      evidenceItems: {
        select: {
          evidenceClass: true,
          title: true,
          description: true,
          capturedByName: true,
          capturedAt: true,
          createdAt: true,
          capturedLat: true,
          capturedLng: true,
          hashSha256: true,
          structuredData: true,
        },
        orderBy: { capturedAt: "asc" as const },
      },
    },
  });

  if (!inspection) {
    throw new Error("Inspection not found");
  }

  if (!(await ownsRecord(userId, inspection))) {
    throw new Error("Unauthorised: not the owner of this inspection");
  }

  const data: DisputePackData = {
    prices,
    gstTreatment: getGstTreatment(
      inspection.user?.organization?.country === "NZ" ? "NZ" : "AU",
    ),
    inspection: {
      id: inspection.id,
      inspectionNumber: inspection.inspectionNumber,
      propertyAddress: inspection.propertyAddress,
      propertyPostcode: inspection.propertyPostcode,
      technicianName: inspection.technicianName,
      inspectionDate: inspection.inspectionDate,
      status: inspection.status,
      createdAt: inspection.createdAt,
      submittedAt: inspection.submittedAt,
      processedAt: inspection.processedAt,
    },
    classifications: inspection.classifications,
    affectedAreas: inspection.affectedAreas,
    moistureReadings: inspection.moistureReadings,
    scopeItems: inspection.scopeItems,
    costEstimates: inspection.costEstimates,
    evidenceItems: inspection.evidenceItems,
  };

  // ── Build the PDF ────────────────────────────────────────────────────────
  const pdfDoc = await PDFDocument.create();
  pdfDoc.setTitle(`Dispute Defence Pack - ${data.inspection.inspectionNumber}`);
  pdfDoc.setSubject("Dispute Evidence Package (references IICRC S500)");
  pdfDoc.setCreator("RestoreAssist");
  pdfDoc.setProducer("RestoreAssist (pdf-lib)");

  const w = new PDFWriter(pdfDoc);
  await w.init();

  // ────────────────────────────────────────────────────────────────────────
  // 1. COVER PAGE
  // ────────────────────────────────────────────────────────────────────────
  drawCoverPage(w, data);

  // ────────────────────────────────────────────────────────────────────────
  // 2. EXECUTIVE SUMMARY
  // ────────────────────────────────────────────────────────────────────────
  w.newPage();
  drawExecutiveSummary(w, data);

  // ────────────────────────────────────────────────────────────────────────
  // 3. EVIDENCE TIMELINE
  // ────────────────────────────────────────────────────────────────────────
  drawEvidenceTimeline(w, data);

  // ────────────────────────────────────────────────────────────────────────
  // 4. MOISTURE READING PROGRESSION
  // ────────────────────────────────────────────────────────────────────────
  drawMoistureProgression(w, data);

  // ────────────────────────────────────────────────────────────────────────
  // 5. SCOPE OF WORKS
  // ────────────────────────────────────────────────────────────────────────
  drawScopeOfWorks(w, data);

  // ────────────────────────────────────────────────────────────────────────
  // 6. STANDARDS ATTESTATION
  // ────────────────────────────────────────────────────────────────────────
  drawStandardsAttestation(w, data);

  // ────────────────────────────────────────────────────────────────────────
  // 7. CHAIN OF CUSTODY APPENDIX
  // ────────────────────────────────────────────────────────────────────────
  drawChainOfCustody(w, data);

  const pdfBytes = await pdfDoc.save();
  return pdfBytes;
}

// ── Section Renderers ──────────────────────────────────────────────────────────

function drawCoverPage(w: PDFWriter, data: DisputePackData): void {
  const page = w.getPage();
  const boldFont = w.getBoldFont();
  const font = w.getFont();

  // Navy header bar
  page.drawRectangle({
    x: 0,
    y: PAGE_H - 80,
    width: PAGE_W,
    height: 80,
    color: NAVY,
  });

  page.drawText("RestoreAssist", {
    x: MARGIN,
    y: PAGE_H - 35,
    size: 22,
    font: boldFont,
    color: WHITE,
  });

  page.drawText("DISPUTE DEFENCE PACK", {
    x: MARGIN,
    y: PAGE_H - 60,
    size: 14,
    font: font,
    color: LIGHT_ACCENT,
  });

  // Accent stripe
  page.drawRectangle({
    x: 0,
    y: PAGE_H - 84,
    width: PAGE_W,
    height: 4,
    color: WARM_ACCENT,
  });

  // Main content area
  w.skip(120);

  // Inspection reference box
  w.getPage().drawRectangle({
    x: MARGIN,
    y: w.getY() - 4,
    width: CONTENT_WIDTH,
    height: 40,
    color: LIGHT_GRAY,
  });
  w.getPage().drawText("INSPECTION REFERENCE", {
    x: MARGIN + 10,
    y: w.getY() + 16,
    size: 8,
    font: font,
    color: SECONDARY,
  });
  w.getPage().drawText(sanitize(data.inspection.inspectionNumber), {
    x: MARGIN + 10,
    y: w.getY(),
    size: 16,
    font: boldFont,
    color: NAVY,
  });
  w.skip(52);

  // Key details
  w.kvPair("Property Address", data.inspection.propertyAddress);
  w.kvPair("Postcode", data.inspection.propertyPostcode);
  w.kvPair("Technician", data.inspection.technicianName ?? "Not specified");
  w.kvPair("Inspection Date", fmtDate(data.inspection.inspectionDate));
  w.kvPair("Submitted", fmtDate(data.inspection.submittedAt));
  w.kvPair("Processed", fmtDate(data.inspection.processedAt));
  w.kvPair("Status", data.inspection.status);

  w.skip(20);

  // Classification summary if available
  if (data.classifications.length > 0) {
    const primary = data.classifications[0];
    w.subHeading("Primary Classification");
    w.kvPair("Category", `${primary.category} (${primary.standardReference})`);
    w.kvPair("Class", primary.class);
    if (primary.confidence != null) {
      w.kvPair("Confidence", `${primary.confidence.toFixed(0)}%`);
    }
  }

  w.skip(30);
  w.hr();
  w.skip(10);

  w.drawText(`Generated: ${fmtDateTime(new Date())}`, {
    size: 8,
    color: SECONDARY,
  });
  w.drawText(
    "Prepared in accordance with IICRC S500:2021 Standard and Reference Guide for Professional Water Damage Restoration",
    { size: 8, color: SECONDARY },
  );
  w.drawText(
    "This document is intended for dispute resolution and insurance claim adjudication purposes.",
    { size: 8, color: SECONDARY },
  );
}

function drawExecutiveSummary(w: PDFWriter, data: DisputePackData): void {
  w.heading("Executive Summary");

  // Classification details
  if (data.classifications.length > 0) {
    const primary = data.classifications[0];
    w.subHeading("Damage Classification (IICRC S500:2021)");

    const catDesc: Record<string, string> = {
      "1": "Category 1 - Clean Water (IICRC S500:2021 \u00A76.1.1)",
      "2": "Category 2 - Grey Water (IICRC S500:2021 \u00A76.1.2)",
      "3": "Category 3 - Black Water (IICRC S500:2021 \u00A76.1.3)",
    };
    const classDesc: Record<string, string> = {
      "1": "Class 1 - Least amount of water absorption (IICRC S500:2021 \u00A76.2.1)",
      "2": "Class 2 - Significant water absorption (IICRC S500:2021 \u00A76.2.2)",
      "3": "Class 3 - Greatest amount of water absorption (IICRC S500:2021 \u00A76.2.3)",
      "4": "Class 4 - Specialty drying situations (IICRC S500:2021 \u00A76.2.4)",
    };

    w.kvPair(
      "Water Category",
      catDesc[primary.category] ?? `Category ${primary.category}`,
    );
    w.kvPair(
      "Damage Class",
      classDesc[primary.class] ?? `Class ${primary.class}`,
    );
    w.skip(4);
    w.drawText(primary.justification, { size: 8, color: SECONDARY });
    w.skip(8);
  }

  // Affected areas summary
  if (data.affectedAreas.length > 0) {
    w.subHeading("Affected Areas");
    const summary = formatAffectedAreaSummary(data.affectedAreas);
    w.kvPair("Total Affected Areas", String(data.affectedAreas.length));
    w.kvPair("Total Affected Area", summary.total);
    w.skip(4);

    for (const line of summary.lines) {
      w.drawText(line, { size: 8 });
    }
    w.skip(8);
  }

  // Scope summary
  if (data.scopeItems.length > 0) {
    w.subHeading("Scope Summary");
    w.kvPair("Selected Scope Items", String(data.scopeItems.length));
  }

  // Cost summary
  if (data.prices && data.costEstimates.length > 0) {
    const { subtotal, gst, total } = estimateTotals(data);
    const { current } = matchEstimate(data.costEstimates, data.scopeItems);
    w.subHeading(current ? "Estimated Value" : "Estimated Value (saved before the scope changed)");
    w.kvPair("Subtotal (ex GST)", fmtCurrency(subtotal));
    w.kvPair(`GST (${data.gstTreatment.percentLabel})`, fmtCurrency(gst));
    w.kvPair("Total (inc GST)", fmtCurrency(total));
  }

  // Evidence count summary
  w.skip(10);
  w.subHeading("Evidence Overview");
  w.kvPair("Total Evidence Items", String(data.evidenceItems.length));
  w.kvPair("Moisture Readings", String(data.moistureReadings.length));

  const verified = data.evidenceItems.filter((e) => e.hashSha256).length;
  w.kvPair("Items with Chain-of-Custody Hash", String(verified));
}

function drawEvidenceTimeline(w: PDFWriter, data: DisputePackData): void {
  if (data.evidenceItems.length === 0) return;

  w.heading("Evidence Timeline");
  w.drawText(
    "All evidence items captured during the inspection, ordered chronologically. Each item includes IICRC S500:2021 section references, and its chain-of-custody hash where one was recorded.",
    { size: 8, color: SECONDARY },
  );
  // RA-7090 round 2 (MUST-FIX 1): make the distinction explicit in the
  // document itself, not just in the data.
  w.drawText(
    'Timestamps show the capture time claimed by the capturing device, and "Rec:" the time this system received the evidence. Where the two differ materially, the received time is the independently verifiable one.',
    { size: 8, color: SECONDARY },
  );
  w.skip(8);

  // Table columns
  const cols = [
    { label: "Timestamp", x: MARGIN, width: 80 },
    { label: "Evidence Class", x: MARGIN + 82, width: 70 },
    { label: "Description", x: MARGIN + 154, width: 130 },
    { label: "S500 Section", x: MARGIN + 286, width: 75 },
    { label: "GPS", x: MARGIN + 363, width: 80 },
    { label: "Custody Hash", x: MARGIN + 445, width: 50 },
  ];

  w.tableHeaderRow(cols);

  for (const [index, item] of data.evidenceItems.entries()) {
    w.tableRow([
      {
        // RA-7090 (MUST-FIX 1 / round-4 MUST-FIX A): show the SERVER receipt
        // time beneath the capture time. On a signed record capturedAt comes
        // from the client's manifest, so printing it alone would let a
        // backdated claim read as established fact. "Rec:" is what this
        // system itself observed and cannot be signed into the past — it is
        // drawn as its own line so the 80pt column cannot truncate it away.
        text: fmtDateTime(item.capturedAt),
        sub: receiptTimeFragment(item),
        x: cols[0].x,
        width: cols[0].width,
      },
      {
        text: evidenceClassLabel(item.evidenceClass),
        x: cols[1].x,
        width: cols[1].width,
      },
      { text: `${index + 1}. ${titleInTable(item.title)}`, x: cols[2].x, width: cols[2].width },
      {
        text: s500SectionForEvidenceClass(item.evidenceClass),
        x: cols[3].x,
        width: cols[3].width,
      },
      {
        text: fmtGps(item.capturedLat, item.capturedLng),
        x: cols[4].x,
        width: cols[4].width,
      },
      {
        text: shortHash(item.hashSha256),
        x: cols[5].x,
        width: cols[5].width,
        color: item.hashSha256 ? GREEN : RED,
      },
    ]);
  }
}

function drawMoistureProgression(w: PDFWriter, data: DisputePackData): void {
  if (data.moistureReadings.length === 0) return;

  w.heading("Moisture Reading Progression");
  w.drawText(
    "Moisture readings grouped by location/room, showing progression over time against IICRC S500:2021 target levels (S500:2021 \u00A77.2).",
    { size: 8, color: SECONDARY },
  );
  w.skip(8);

  // Group readings by location
  const byLocation = new Map<string, typeof data.moistureReadings>();
  for (const reading of data.moistureReadings) {
    const key = reading.location;
    if (!byLocation.has(key)) byLocation.set(key, []);
    byLocation.get(key)!.push(reading);
  }

  const cols = [
    { label: "Date", x: MARGIN, width: 90 },
    { label: "Location", x: MARGIN + 92, width: 80 },
    { label: "Material", x: MARGIN + 174, width: 70 },
    { label: "Reading (%)", x: MARGIN + 246, width: 55 },
    { label: "Target (%)", x: MARGIN + 303, width: 55 },
    { label: "Status", x: MARGIN + 360, width: 60 },
  ];

  const entries = Array.from(byLocation.entries());
  for (let ei = 0; ei < entries.length; ei++) {
    const [location, readings] = [entries[ei][0], entries[ei][1]];
    w.subHeading(location);
    w.tableHeaderRow(cols);

    for (const r of readings) {
      const target = moistureTarget(r.surfaceType);
      const isAbove = r.moistureLevel > target;
      const status = isAbove ? "Above Target" : "Within Target";
      const statusColor = isAbove ? RED : GREEN;

      w.tableRow([
        { text: fmtDateTime(r.recordedAt), x: cols[0].x, width: cols[0].width },
        { text: r.location, x: cols[1].x, width: cols[1].width },
        { text: r.surfaceType, x: cols[2].x, width: cols[2].width },
        {
          text: r.moistureLevel.toFixed(1),
          x: cols[3].x,
          width: cols[3].width,
          color: isAbove ? RED : GREEN,
        },
        { text: target.toFixed(1), x: cols[4].x, width: cols[4].width },
        {
          text: status,
          x: cols[5].x,
          width: cols[5].width,
          color: statusColor,
        },
      ]);
    }
    w.skip(8);
  }
}

/** What a line is marked with when it doesn't price an item as it stands now. */
const LINE_NOTES: Record<LineMatch<unknown>["kind"], string | null> = {
  current: null,
  job: null,
  changed: "Item changed since this estimate",
  unclear: "Which item this is for was not recorded",
  gone: "Not in the current scope",
};

function scopeItemLine(item: DisputePackData["scopeItems"][number]): string {
  const amount = [item.quantity, item.unit].filter((part) => part != null && part !== "").join(" ");
  return `- ${item.description}${item.quantity == null ? "" : ` (${amount})`}`;
}

function drawScopeItems(w: PDFWriter, items: DisputePackData["scopeItems"]): void {
  for (const item of items) {
    w.drawText(scopeItemLine(item), { size: 8 });
    w.drawText(`  Justification: ${item.justification?.trim() || "Not recorded"}`, {
      size: 7,
      color: SECONDARY,
    });
    if (!allWhole(item.description, item.unit, item.justification)) {
      w.drawText(`  ${NOT_WHOLE}`, { size: 7, color: RED });
    }
  }
}

function drawScopeOfWorks(w: PDFWriter, data: DisputePackData): void {
  if (data.costEstimates.length === 0 && data.scopeItems.length === 0) return;

  w.heading("Scope of Works");
  if (!data.prices) {
    w.drawText("Prices are left out of this copy.", { size: 8, color: SECONDARY });
  }
  const estimate = matchEstimate(data.costEstimates, data.scopeItems);
  // The estimate is a copy made when it was generated. Where the scope has
  // changed since, the table is that estimate and not the scope.
  const outOfDate = data.costEstimates.length > 0 && !estimate.current;
  if (outOfDate) {
    w.subHeading("Saved estimate, not the current scope");
    w.drawText(
      "The scope of works has changed since this estimate was saved, and the two do not match. " +
        "Each difference is marked below. Generate the cost estimate again before relying on it.",
      { size: 8, color: RED },
    );
  } else {
    w.drawText(
      data.prices && data.costEstimates.length > 0
        ? "All selected scope items with quantities, rates, and the reason recorded for each. Rates sourced from cost library or manual entry."
        : "All selected scope items with quantities and the reason recorded for each.",
      { size: 8, color: SECONDARY },
    );
  }
  w.skip(8);

  if (data.costEstimates.length === 0) {
    drawScopeItems(w, data.scopeItems);
    return;
  }

  // A copy without prices has no columns for them.
  const cols = data.prices
    ? [
        { label: "Item", x: MARGIN, width: 150 },
        { label: "Qty", x: MARGIN + 152, width: 35 },
        { label: "Unit", x: MARGIN + 189, width: 40 },
        { label: "Rate", x: MARGIN + 231, width: 55 },
        { label: "Total", x: MARGIN + 288, width: 60 },
        { label: "Reason", x: MARGIN + 350, width: 145 },
      ]
    : [
        { label: "Item", x: MARGIN, width: 200 },
        { label: "Qty", x: MARGIN + 202, width: 35 },
        { label: "Unit", x: MARGIN + 239, width: 40 },
        { label: "Reason", x: MARGIN + 281, width: 214 },
      ];
  w.tableHeaderRow(cols);
  for (const { line, match } of estimate.lines) {
    const item = "item" in match ? match.item : undefined;
    w.wrappedRow(cols, [
      line.description,
      line.quantity.toString(),
      line.unit,
      ...(data.prices ? [fmtRate(line.rate), fmtCurrency(line.total)] : []),
      match.kind === "job" ? "-" : item?.justification?.trim() || "Not recorded",
    ], [LINE_NOTES[match.kind], allWhole(line.description, line.unit, item?.justification) ? null : NOT_WHOLE]
      .filter(Boolean).join(". ") || null);
  }

  if (data.prices) drawEstimateTotals(w, data);

  if (estimate.unpriced.length > 0) {
    w.skip(4);
    w.subHeading("In the current scope, but not in this estimate");
    drawScopeItems(w, estimate.unpriced);
  }
}

/** The estimate's totals, added in whole cents so that the three printed agree. */
function estimateTotals(data: DisputePackData) {
  const subtotal = data.costEstimates.reduce((sum, line) => sum + Math.round(line.total * 100), 0);
  const gst = computeGstCents(subtotal, data.gstTreatment.country);
  return { subtotal: subtotal / 100, gst: gst / 100, total: (subtotal + gst) / 100 };
}

function drawEstimateTotals(w: PDFWriter, data: DisputePackData): void {
  w.skip(4);
  w.hr();
  const { subtotal, gst, total } = estimateTotals(data);
  w.tableRow(
    [
      { text: "Subtotal (ex GST)", x: MARGIN, width: 280 },
      { text: "", x: MARGIN + 152, width: 35 },
      { text: "", x: MARGIN + 189, width: 40 },
      { text: "", x: MARGIN + 231, width: 55 },
      { text: fmtCurrency(subtotal), x: MARGIN + 288, width: 60 },
      { text: "", x: MARGIN + 350, width: 145 },
    ],
    { bold: true },
  );
  w.tableRow(
    [
      {
        text: `GST (${data.gstTreatment.percentLabel})`,
        x: MARGIN,
        width: 280,
      },
      { text: "", x: MARGIN + 152, width: 35 },
      { text: "", x: MARGIN + 189, width: 40 },
      { text: "", x: MARGIN + 231, width: 55 },
      { text: fmtCurrency(gst), x: MARGIN + 288, width: 60 },
      { text: "", x: MARGIN + 350, width: 145 },
    ],
    { bold: true },
  );
  w.tableRow(
    [
      { text: "Total (inc GST)", x: MARGIN, width: 280 },
      { text: "", x: MARGIN + 152, width: 35 },
      { text: "", x: MARGIN + 189, width: 40 },
      { text: "", x: MARGIN + 231, width: 55 },
      { text: fmtCurrency(total), x: MARGIN + 288, width: 60 },
      { text: "", x: MARGIN + 350, width: 145 },
    ],
    { bold: true },
  );
}

/** An item's name in a table: never blank, and marked when it isn't all there. */
function titleInTable(title: string | null | undefined): string {
  const { text, whole } = pdfText(title ?? "");
  if (!text) return whole ? "No name" : "Name can't be shown here";
  return whole ? text : `[In part] ${text}`;
}

/**
 * An item's name in running text, after its number in the Evidence Timeline:
 * several items can share a name. It is never blank, and a name these fonts
 * can't draw in full comes with the time the evidence was captured.
 */
function evidenceName({ title, capturedAt }: DisputePackData["evidenceItems"][number], number: number): string {
  const { text, whole } = pdfText(title ?? "");
  const name = text || (whole ? "an item with no name" : "an item whose name can't be shown here");
  const short = name.length > 60 ? `${name.slice(0, 57)}...` : name;
  return `item ${number}, ${whole ? short : `${short} (captured ${fmtDateTime(capturedAt)})`}`;
}

/** Says how many evidence items carry a hash, and names those that do not. */
function custodyHashStatement(data: DisputePackData): string {
  const items = data.evidenceItems;
  if (items.length === 0) return "No evidence items are included in this report.";
  const without = items.filter((item) => !item.hashSha256);
  if (without.length === 0) {
    return "Every evidence item is cryptographically hashed (SHA-256) for chain-of-custody integrity.";
  }
  return (
    `${items.length - without.length} of ${items.length} evidence items are cryptographically hashed ` +
    "(SHA-256) for chain-of-custody integrity. No hash is recorded for: " +
    `${without.map((item) => evidenceName(item, items.indexOf(item) + 1)).join("; ")}.`
  );
}

function drawStandardsAttestation(w: PDFWriter, data: DisputePackData): void {
  w.heading("Standards Attestation");
  w.skip(8);

  const attestation =
    "This report was prepared in accordance with IICRC S500:2021 Standard and Reference Guide " +
    "for Professional Water Damage Restoration. All evidence items are time-stamped, GPS-tagged " +
    `where device capabilities permit. ${custodyHashStatement(data)} The inspection methodology follows the procedures outlined in IICRC S500:2021 ` +
    "\u00A710 (Documentation) and \u00A77 (Monitoring and Evaluation).";

  w.drawText(attestation, { size: 9, color: TEXT_COLOR });
  w.skip(12);

  w.subHeading("Applicable Standards");
  w.drawText(
    "- IICRC S500:2021 Standard and Reference Guide for Professional Water Damage Restoration",
    { size: 8 },
  );
  w.drawText(
    "- IICRC S520:2024 Standard for Professional Mould Remediation (where applicable)",
    { size: 8 },
  );
  w.drawText(
    "- Australian Building Codes Board — National Construction Code 2022 (jurisdiction-specific requirements)",
    { size: 8 },
  );
  w.skip(12);

  w.subHeading("Technician Declaration");
  w.drawText(
    `I, ${sanitize(data.inspection.technicianName) || "[Technician Name]"}, declare that the information ` +
      "contained in this Dispute Defence Pack is true and correct to the best of my knowledge. " +
      "All measurements were taken using calibrated instruments in accordance with manufacturer " +
      "specifications and IICRC S500:2021 \u00A77 guidelines.",
    { size: 9 },
  );

  w.skip(30);
  w.drawText("Signature: ____________________________", { size: 9 });
  w.skip(6);
  w.drawText(
    `Name: ${sanitize(data.inspection.technicianName) || "____________________________"}`,
    { size: 9 },
  );
  w.skip(6);
  w.drawText(`Date: ${fmtDate(new Date())}`, { size: 9 });
}

function drawChainOfCustody(w: PDFWriter, data: DisputePackData): void {
  // Numbered as they are in the Evidence Timeline.
  const hashItems = data.evidenceItems
    .map((item, index) => ({ item, number: index + 1 }))
    .filter(({ item }) => item.hashSha256);
  if (hashItems.length === 0) return;

  w.heading("Appendix: Chain of Custody — SHA-256 Hashes");
  w.drawText(
    "Full cryptographic hashes for the evidence items that have one. Each was worked out from the file " +
      "RestoreAssist received, and shows whether that file has been modified since (IICRC S500:2021 \u00A710.6).",
    { size: 8, color: SECONDARY },
  );
  w.skip(8);

  const cols = [
    { label: "Evidence Item", x: MARGIN, width: 180 },
    { label: "SHA-256 Hash", x: MARGIN + 182, width: 315 },
  ];

  w.tableHeaderRow(cols);

  for (const { item, number } of hashItems) {
    w.tableRow([
      { text: `${number}. ${titleInTable(item.title)}`, x: cols[0].x, width: cols[0].width },
      { text: item.hashSha256 ?? "", x: cols[1].x, width: cols[1].width },
    ]);
  }

  w.skip(12);
  w.drawText("End of Dispute Defence Pack", { size: 8, color: SECONDARY });
}
