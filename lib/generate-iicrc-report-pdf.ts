/**
 * IICRC report PDF generator (RA-428)
 * Produces a professional, insurer-grade PDF from RestoreAssist report data.
 *
 * The report is aligned to the IICRC standard for its claim type and says so
 * as a reference only. It never states that the report or the job is
 * compliant with, or certified against, a standard (RA-7665). The edition
 * comes from lib/nir-standards-mapping.ts, never a hand-typed year.
 *
 * Sections:
 *   1. Header + property details
 *   2. Water damage classification (S500 §10.4)
 *   3. Affected areas / rooms
 *   4. Moisture readings table (S500 §10)
 *   5. Equipment deployment log (S500 §6)
 *   6. Psychrometric data (S500 §5)
 *   6A. Sampling & laboratory results (mould jobs only, RA-7686)
 *   6B. Independent verification handoff (mould jobs only, RA-8373)
 *   6C. Room observations: odour, visible growth, staining (any job, RA-7694)
 *   7. Inspection report narrative
 *   8. Drying goal basis (reference readings; guide values marked, RA-8508)
 *   9. Signed declaration
 */

import {
  mouldLabResultRows,
  shouldPrintMouldLabResults,
  type MouldLabAssessment,
} from "@/lib/reports/mould-lab-results";
import {
  ROOM_OBSERVATIONS_NOTICE,
  roomObservationGroups,
  roomObservationsOmittedNotice,
  shouldPrintRoomObservations,
  type ReportRoomObservation,
} from "@/lib/reports/room-observations";
import {
  MOISTURE_GUIDE_HINT,
  MOISTURE_GUIDE_LABEL,
  dryingGoalTableRows,
  moistureRowGoal,
  pickReferenceReadings,
  type ReferenceCandidate,
} from "@/lib/iicrc-dry-standards";
import {
  buildVerificationHandoff,
  verificationHandoffRows,
} from "@/lib/reports/independent-verification-handoff";
import { PDFDocument, rgb, StandardFonts } from "pdf-lib";
import { shownCompletionDate } from "@/lib/analytics/report-period";
import { zoneOfDate } from "@/lib/locale/format";
import {
  hexToRgb,
  RA_DEFAULT_PRIMARY_COLOR,
  type ClientBrandTheme,
} from "@/lib/clients/brand";
import { loadAndEmbedLogo } from "@/lib/documents/kit/logo";
import { drawAiOwnershipWatermark } from "@/lib/reports/ai-ownership-watermark";
import {
  reportStandard,
  resolveClaimProfile,
} from "@/lib/claims/claim-profiles";
import {
  currentS500Citations,
  customerStandardCite,
  customerStandardDesignation,
  type StandardKey,
} from "@/lib/nir-standards-mapping";
import { readEquipmentDeploymentLog } from "@/lib/reports/stored-equipment-pricing";
import {
  type StormReportAssessment,
  stormFindingRows,
  stormSafetyRows,
} from "@/lib/reports/storm-assessment-rows";

/**
 * RA-8508: PDF moisture rows as owner inputs. Rows come from the relational
 * adapter (lib/reports/pdf-moisture-readings.ts, which carries `unit`) or from
 * legacy JSON (no unit, no baseline flag, so never a reference).
 */
function pdfReferenceCandidates(rows: any[]): ReferenceCandidate[] {
  return rows.map((r) => ({
    surfaceType: r.surfaceType ?? r.material ?? r.materialType ?? null,
    moistureLevel:
      typeof r.moistureLevel === "number" ? r.moistureLevel : Number.parseFloat(String(r.moistureLevel ?? "")),
    isBaseline: r.isBaseline === true,
    unit: typeof r.unit === "string" ? r.unit : null,
    // Relational rows are queried with invalidatedAt: null; JSON rows carry none.
    invalidatedAt: null,
    recordedAt: r.date ?? null,
  }));
}

// ─── Types ────────────────────────────────────────────────────────────────────

export interface IICRCReportData {
  id: string;
  reportNumber?: string | null;
  title?: string | null;
  clientName?: string | null;
  propertyAddress?: string | null;
  propertyPostcode?: string | null;
  inspectionDate?: Date | string | null;
  completionDate?: Date | string | null;
  /** With these, a reopened report prints no completion date. */
  status?: string | null;
  createdAt?: Date | string | null;
  lastEditedAt?: Date | string | null;
  waterCategory?: string | null;
  waterClass?: string | null;
  sourceOfWater?: string | null;
  affectedArea?: number | null;
  hazardType?: string | null;
  detailedReport?: string | null;
  scopeOfWorksDocument?: string | null;
  totalCost?: number | null;
  /**
   * RA-8847: set only by lib/portal/client-report-view.ts. A client copy's
   * moisture rows arrive with their reading text, goal and status already
   * decided, so the link page and its PDF cannot differ. No office caller sets
   * it, and the office document prints as before (RA-8855 owns any change).
   */
  clientCopy?: boolean;
  /**
   * RA-8847: the work and price of a client copy, already picked field by field
   * by lib/portal/client-report-view.ts. A client copy sends this instead of
   * the written scope of works document.
   */
  clientWork?: {
    items: Array<{ description: string; quantity: number | null; unit: string | null }>;
    totalCost: number | null;
  };
  insurerClaimNumber?: string | null;
  moistureReadings?: any;
  psychrometricReadings?: any;
  psychrometricAssessment?: any;
  /** Opaque: only stored-equipment-pricing.ts reads inside it. */
  equipmentSelection?: unknown;
  scopeAreas?: any;
  country?: string | null;
  /** RA-7686: the job's claim type and mould sampling record, for Section 6A. */
  claimType?: string | null;
  mouldAssessment?: MouldLabAssessment | null;
  /** RA-8592: the saved storm record, for Sections 6D and 6E. */
  stormAssessment?: StormReportAssessment | null;
  /** RA-7694: per-room odour, visible growth and staining, for Section 6C. */
  roomObservations?: ReportRoomObservation[] | null;
  /** Recorded observations beyond the bounded read, so the report can say so. */
  roomObservationsOmitted?: number | null;
  user?: {
    name?: string | null;
    email?: string | null;
    businessName?: string | null;
    businessAddress?: string | null;
    businessABN?: string | null;
  } | null;
  client?: {
    name?: string | null;
    email?: string | null;
    phone?: string | null;
    company?: string | null;
  } | null;
}

// ─── Constants ────────────────────────────────────────────────────────────────

const A4_W = 595;
const A4_H = 842;
const MARGIN = 48;
const COL_W = A4_W - MARGIN * 2;
const LINE = 15;

const C_NAVY = rgb(0.11, 0.18, 0.28);
const C_CYAN = rgb(0.0, 0.69, 0.79);
const C_TEXT = rgb(0.1, 0.1, 0.1);
const C_MUTED = rgb(0.45, 0.45, 0.45);
const C_LIGHT = rgb(0.94, 0.96, 0.98);
const C_WHITE = rgb(1, 1, 1);

const WATER_CATEGORIES: Record<string, string> = {
  "1": "Category 1 — Clean Water (AS-IICRC S500:2025 §10.4.1)",
  "2": "Category 2 — Significantly Contaminated (AS-IICRC S500:2025 §10.4.1)",
  "3": "Category 3 — Grossly Contaminated (AS-IICRC S500:2025 §10.4.1)",
};

const DAMAGE_CLASSES: Record<string, string> = {
  "1": "Class 1 — Least Amount of Water Absorption (AS-IICRC S500:2025 §10.4.3)",
  "2": "Class 2 — Significant Amount of Absorption (AS-IICRC S500:2025 §10.4.3)",
  "3": "Class 3 — Greatest Amount of Absorption (AS-IICRC S500:2025 §10.4.3)",
  "4": "Class 4 — Specialty Drying Situations (AS-IICRC S500:2025 §10.4.3)",
};

// ─── Table cells ──────────────────────────────────────────────────────────────

const CELL_SIZE = 8;
/** Clear space on each side of a cell's text, inside its column. */
const CELL_INSET = 4;
/** Distance between the lines of a wrapped cell. */
const CELL_LINE = 10;
/** The height of a one-line row. */
const ROW_H = LINE + 4;
/** The most lines one row can hold on an otherwise empty page. */
const ROW_MAX_LINES = 1 + Math.floor((A4_H - 56 - 56 - ROW_H) / CELL_LINE);

/**
 * Break a cell's text into lines no wider than maxW. Each line is a slice of the
 * text as given: it ends on a space, which the line break stands for, or inside
 * a word that is wider than the column by itself. No other character is removed.
 * Widths are summed a character at a time: widthOfTextAtSize on a whole string
 * applies kerning, drawText does not, so it reads narrower than what is drawn.
 */
function wrapCell(text: string, maxW: number, font: any): string[] {
  const lines: string[] = [];
  let start = 0;
  do {
    let end = start;
    let width = 0;
    let word = false;
    /** The last space on this line that has a word before it. */
    let space = -1;
    while (end < text.length) {
      const ch = text[end];
      width += font.widthOfTextAtSize(ch, CELL_SIZE);
      // A line always takes one character, so a very narrow column still ends.
      if (width > maxW && end > start) break;
      if (ch !== " ") word = true;
      else if (word) space = end;
      end++;
    }
    const full = end < text.length;
    const cut = full && text[end] !== " " && space >= 0 ? space : end;
    lines.push(text.slice(start, cut));
    start = full && text[cut] === " " ? cut + 1 : cut;
  } while (start < text.length);
  return lines;
}

// ─── PDF Helper Class ─────────────────────────────────────────────────────────

class PDFWriter {
  doc: PDFDocument;
  page!: ReturnType<PDFDocument["addPage"]>;
  y = 0;
  bold: any;
  regular: any;

  constructor(doc: PDFDocument, bold: any, regular: any) {
    this.doc = doc;
    this.bold = bold;
    this.regular = regular;
  }

  newPage() {
    this.page = this.doc.addPage([A4_W, A4_H]);
    this.y = A4_H - 56;
  }

  ensureSpace(needed: number) {
    if (this.y - needed < 56) this.newPage();
  }

  text(
    str: string,
    opts: {
      x?: number;
      size?: number;
      font?: any;
      color?: any;
      maxWidth?: number;
      bold?: boolean;
    } = {},
  ): number {
    const font = opts.font ?? (opts.bold ? this.bold : this.regular);
    const size = opts.size ?? 10;
    const color = opts.color ?? C_TEXT;
    const x = opts.x ?? MARGIN;
    const maxW = opts.maxWidth ?? COL_W;

    const safe = sanitise(str);
    if (!safe) return this.y;

    if (maxW) {
      const words = safe.split(" ");
      let line = "";
      for (const word of words) {
        const test = line ? `${line} ${word}` : word;
        if (font.widthOfTextAtSize(test, size) > maxW && line) {
          this.ensureSpace(LINE);
          this.page.drawText(line, { x, y: this.y, size, font, color });
          this.y -= LINE;
          line = word;
        } else {
          line = test;
        }
      }
      if (line) {
        this.ensureSpace(LINE);
        this.page.drawText(line, { x, y: this.y, size, font, color });
        this.y -= LINE;
      }
    } else {
      this.ensureSpace(LINE);
      this.page.drawText(safe, { x, y: this.y, size, font, color });
      this.y -= LINE;
    }
    return this.y;
  }

  gap(n = 8) {
    this.y -= n;
  }

  rule(color = C_LIGHT, thickness = 0.5) {
    this.page.drawLine({
      start: { x: MARGIN, y: this.y },
      end: { x: A4_W - MARGIN, y: this.y },
      thickness,
      color,
    });
    this.y -= 6;
  }

  sectionHeader(title: string) {
    this.ensureSpace(28);
    this.page.drawRectangle({
      x: MARGIN,
      y: this.y - 2,
      width: COL_W,
      height: 18,
      color: C_NAVY,
    });
    this.page.drawText(sanitise(title), {
      x: MARGIN + 6,
      y: this.y + 2,
      size: 10,
      font: this.bold,
      color: C_WHITE,
    });
    this.y -= 20;
  }

  kv(label: string, value: string | null | undefined, labelW = 140) {
    if (!value) return;
    this.ensureSpace(LINE + 4);
    this.page.drawText(sanitise(label), {
      x: MARGIN,
      y: this.y,
      size: 9,
      font: this.bold,
      color: C_MUTED,
    });
    this.text(value, { x: MARGIN + labelW, size: 9, maxWidth: COL_W - labelW });
    this.y += LINE; // kv shares the same line — text() already decremented
    this.y -= LINE;
  }

  /**
   * Every table row. Text wraps inside its own column and the row grows to hold
   * it; the last column runs to the right edge of the row's band. A row moves
   * whole to the next page, and is split only if it is taller than a page.
   */
  tableRow(cells: string[], widths: number[], isHeader = false, shade = false) {
    const font = isHeader ? this.bold : this.regular;
    const color = isHeader ? C_WHITE : C_TEXT;
    let left = MARGIN;
    const columns = cells.map((cell, i) => {
      const x = left + CELL_INSET;
      const right = i === widths.length - 1 ? MARGIN + COL_W : left + widths[i];
      left += widths[i];
      const maxW = right - x - CELL_INSET;
      return { x, lines: wrapCell(sanitise(cell ?? "—"), maxW, font) };
    });
    const total = Math.max(...columns.map((c) => c.lines.length));

    for (let from = 0; from < total; from += ROW_MAX_LINES) {
      const count = Math.min(total - from, ROW_MAX_LINES);
      const below = (count - 1) * CELL_LINE;
      const rowH = ROW_H + below;
      this.ensureSpace(rowH);
      if (isHeader || shade) {
        this.page.drawRectangle({
          x: MARGIN,
          y: this.y - 3 - below,
          width: COL_W,
          height: rowH,
          color: isHeader ? C_NAVY : C_LIGHT,
        });
      }
      for (const { x, lines } of columns) {
        lines.slice(from, from + count).forEach((line, k) => {
          this.page.drawText(line, {
            x,
            y: this.y - k * CELL_LINE,
            size: CELL_SIZE,
            font,
            color,
          });
        });
      }
      this.y -= rowH;
    }
  }
}

// Exported for unit testing (RA-6687). Pure helpers — no side effects.
export function sanitise(s: any): string {
  if (s == null) return "";
  return String(s)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, "")
    .trim();
}

/** A date as the report prints it: the day it was where the business is. */
export function fmtDate(d: Date | string | null | undefined, timeZone?: string | null): string {
  if (!d) return "—";
  try {
    return new Date(d).toLocaleDateString("en-AU", {
      day: "2-digit",
      month: "long",
      year: "numeric",
      timeZone: zoneOfDate(d, timeZone),
    });
  } catch {
    return "—";
  }
}

export function fmtCurrency(n: number | null | undefined): string {
  if (n == null) return "—";
  return new Intl.NumberFormat("en-AU", {
    style: "currency",
    currency: "AUD",
  }).format(n);
}

// ─── Header + Footer ──────────────────────────────────────────────────────────

/** Page header strap, e.g. "Inspection Report | Aligned to AS-IICRC S500:2025". */
export function reportPdfHeaderStrap(std: StandardKey | null, country?: string | null): string {
  return std
    ? `Inspection Report | Aligned to ${customerStandardCite(std, country)}`
    : "Inspection Report";
}

/** Page footer line, e.g. "References AS-IICRC S500:2025 | Alignment, not certification". */
export function reportPdfFooterLine(std: StandardKey | null, country?: string | null): string {
  return std
    ? `References ${customerStandardDesignation(std, country)} | Alignment, not certification`
    : "Restoration inspection report";
}

function drawPageHeader(
  w: PDFWriter,
  reportNumber: string,
  pageNum: number,
  accent: ReturnType<typeof rgb> = C_NAVY,
  std: StandardKey | null = "S500",
  country?: string | null,
) {
  const p = w.page;
  p.drawRectangle({
    x: 0,
    y: A4_H - 36,
    width: A4_W,
    height: 36,
    color: accent,
  });
  p.drawText("RestoreAssist", {
    x: MARGIN,
    y: A4_H - 22,
    size: 13,
    font: w.bold,
    color: C_WHITE,
  });
  p.drawText(reportPdfHeaderStrap(std, country), {
    x: MARGIN + 105,
    y: A4_H - 22,
    size: 8,
    font: w.regular,
    color: rgb(0.7, 0.8, 0.9),
  });
  p.drawText(`${sanitise(reportNumber)} | Page ${pageNum}`, {
    x: A4_W - MARGIN - 110,
    y: A4_H - 22,
    size: 8,
    font: w.regular,
    color: C_WHITE,
  });
}

function drawPageFooter(
  w: PDFWriter,
  accent: ReturnType<typeof rgb> = C_NAVY,
  std: StandardKey | null = "S500",
  country?: string | null,
) {
  const p = w.page;
  p.drawRectangle({ x: 0, y: 0, width: A4_W, height: 28, color: accent });
  p.drawText(
    reportPdfFooterLine(std, country),
    {
      x: MARGIN,
      y: 10,
      size: 7.5,
      font: w.regular,
      color: rgb(0.6, 0.7, 0.8),
    },
  );
  p.drawText(
    `Generated ${new Date().toLocaleDateString("en-AU")} by RestoreAssist`,
    {
      x: A4_W - MARGIN - 145,
      y: 10,
      size: 7.5,
      font: w.regular,
      color: rgb(0.6, 0.7, 0.8),
    },
  );
}

// ─── Main Export ──────────────────────────────────────────────────────────────

/**
 * Optional PDF generator controls.
 *
 * `theme` (P1 #10) overrides the navy header/footer accent with the
 * client's brand primary colour and, when supplied, embeds the client's
 * logo image in the cover header. Null/undefined falls back to the
 * RestoreAssist defaults.
 */
export interface GenerateIICRCReportOptions {
  theme?: ClientBrandTheme;
  /** The business's time zone, whose days the report's dates are. */
  timeZone?: string | null;
  /** When true, stamp AI-draft ownership watermark on every page. */
  showAiDraftWatermark?: boolean;
}

/**
 * Generate the IICRC-aligned inspection report PDF from RestoreAssist report data.
 * Returns a Uint8Array ready to stream as application/pdf.
 */
export async function generateIICRCReportPDF(
  data: IICRCReportData,
  options: GenerateIICRCReportOptions = {},
): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const regular = await doc.embedFont(StandardFonts.Helvetica);

  // Resolve theme — fall back to RA navy when nothing supplied. We parse
  // the hex up front so the per-page draw loop doesn't have to repeat the
  // work; an unparseable hex would already have been rejected by the
  // zod validator at write time.
  const themeHex = options.theme?.primaryColor ?? RA_DEFAULT_PRIMARY_COLOR;
  const themeRgb = (() => {
    try {
      const { r, g, b } = hexToRgb(themeHex);
      return rgb(r, g, b);
    } catch {
      return C_NAVY;
    }
  })();

  // Optional client logo, embedded on the cover header. RA-9025: the one
  // logo loader applies the SSRF guard, a deadline and a size cap; an
  // unreachable or unusable logo falls back to the text-only header so a
  // broken brand asset never blocks a handover.
  const clientLogoImage = await loadAndEmbedLogo(doc, options.theme?.logoUrl);

  const day = (at: Date | string | null | undefined) => fmtDate(at, options.timeZone);

  const w = new PDFWriter(doc, bold, regular);
  w.newPage();

  const { country } = data;
  const water = customerStandardDesignation("S500", country);
  const reportNum =
    data.reportNumber ?? `RA-${data.id.slice(0, 8).toUpperCase()}`;
  // RA-8899: the claim profile decides the title and Section 2. A profile
  // whose writers are not available yet (Trauma / Biohazard) names its own
  // standard, so its title and standard never disagree (spec §24.5a).
  const claimProfile = resolveClaimProfile({
    hazardType: data.hazardType,
    claimType: data.claimType,
  }).profile;
  const waterClassification = claimProfile.pdfClassification === "water";
  // RA-7665 / RA-8282: a mould report references S520, a fire report S700.
  // RA-8899 spec §26.2: one owner, so a stamp never makes a water report
  // cite the Biohazard standard.
  const pdfStandard = reportStandard({
    hazardType: data.hazardType,
    claimType: data.claimType,
  });
  let pageNum = 1;

  // ── SECTION 1: Property & Claim Details ─────────────────────────────────────
  drawPageHeader(w, reportNum, pageNum, themeRgb, pdfStandard, country);
  drawPageFooter(w, themeRgb, pdfStandard, country);
  if (clientLogoImage) {
    // Render the logo inside the header band — top-right, height-capped
    // to the band so it never bleeds into the page body.
    const maxH = 24;
    const scale = maxH / clientLogoImage.height;
    const drawW = clientLogoImage.width * scale;
    w.page.drawImage(clientLogoImage, {
      x: A4_W - MARGIN - drawW,
      y: A4_H - 32,
      width: drawW,
      height: maxH,
    });
  }

  w.y = A4_H - 60;
  w.text("PROFESSIONAL INSPECTION REPORT", {
    size: 16,
    bold: true,
    color: C_NAVY,
  });
  w.gap(4);
  w.text(claimProfile.pdfSubtitle, { size: 10, color: C_CYAN });
  w.gap(10);
  w.rule(C_CYAN, 1.5);
  w.gap(4);

  w.sectionHeader("SECTION 1 — PROPERTY & CLAIM DETAILS");
  w.gap(4);

  // Two-column layout: left = property, right = contractor
  const techName = sanitise(data.user?.name ?? "—");
  const bizName = sanitise(data.user?.businessName ?? "");
  const bizAddress = sanitise(data.user?.businessAddress ?? "");
  const abn = sanitise(data.user?.businessABN ?? "");

  w.kv("Report Number:", reportNum);
  w.kv(
    "Property Address:",
    `${data.propertyAddress ?? ""}${data.propertyPostcode ? `, ${data.propertyPostcode}` : ""}`,
  );
  w.kv("Client Name:", data.clientName ?? data.client?.name ?? null);
  w.kv(
    "Insurer Claim No.:",
    data.insurerClaimNumber ?? "(To be completed by insurer)",
  );
  w.kv("Date of Inspection:", day(data.inspectionDate));
  const { completionDate, status, createdAt, lastEditedAt = null } = data;
  if (completionDate && new Date(completionDate) > new Date()) {
    w.kv("Expected Completion:", day(completionDate));
  } else if (
    completionDate &&
    (!status || !createdAt || shownCompletionDate({ status, completionDate, createdAt, lastEditedAt }))
  ) {
    w.kv("Completion Date:", day(completionDate));
  }
  w.kv("Hazard Type:", data.hazardType ?? claimProfile.shortLabel);
  w.gap(6);
  w.rule();
  w.kv("Attending Technician:", techName);
  if (bizName) w.kv("Company:", bizName);
  if (abn) w.kv("ABN:", abn);
  if (bizAddress) w.kv("Company Address:", bizAddress);
  w.gap(8);

  // ── SECTION 2: Water Damage Classification ───────────────────────────────────
  if (waterClassification) {
    w.sectionHeader(
      `SECTION 2 — WATER DAMAGE CLASSIFICATION (${water} §10.4)`,
    );
    w.gap(4);

    const catLabel = data.waterCategory
      ? (currentS500Citations(WATER_CATEGORIES[data.waterCategory], country) ?? `Category ${data.waterCategory}`)
      : "Not determined";
    const classLabel = data.waterClass
      ? (currentS500Citations(DAMAGE_CLASSES[data.waterClass], country) ?? `Class ${data.waterClass}`)
      : "Not determined";

    // Category badge
    w.page.drawRectangle({
      x: MARGIN,
      y: w.y - 2,
      width: COL_W * 0.48,
      height: 26,
      color: C_LIGHT,
    });
    w.page.drawText("WATER CATEGORY", {
      x: MARGIN + 6,
      y: w.y + 12,
      size: 7,
      font: bold,
      color: C_MUTED,
    });
    w.page.drawText(sanitise(catLabel), {
      x: MARGIN + 6,
      y: w.y - 1,
      size: 8.5,
      font: bold,
      color: C_NAVY,
    });

    const bx = MARGIN + COL_W * 0.52;
    w.page.drawRectangle({
      x: bx,
      y: w.y - 2,
      width: COL_W * 0.48,
      height: 26,
      color: C_LIGHT,
    });
    w.page.drawText("DAMAGE CLASS", {
      x: bx + 6,
      y: w.y + 12,
      size: 7,
      font: bold,
      color: C_MUTED,
    });
    w.page.drawText(sanitise(classLabel), {
      x: bx + 6,
      y: w.y - 1,
      size: 8.5,
      font: bold,
      color: C_NAVY,
    });
    w.y -= 30;
    w.gap(8);

    if (data.sourceOfWater) w.kv("Source of Water:", data.sourceOfWater);
    if (data.affectedArea != null)
      w.kv("Total Affected Area:", `${data.affectedArea} m²`);
    w.gap(8);
  } else {
    // RA-8899: a non-water claim prints its claim type and standard, with no
    // water category or class.
    w.sectionHeader("SECTION 2 — CLAIM CLASSIFICATION");
    w.gap(4);
    w.kv("Claim Type:", claimProfile.shortLabel);
    if (pdfStandard)
      w.kv("Reference standard:", customerStandardDesignation(pdfStandard, country));
    if (data.affectedArea != null)
      w.kv("Total Affected Area:", `${data.affectedArea} m²`);
    w.gap(8);
  }

  // ── SECTION 3: Affected Areas ────────────────────────────────────────────────
  const scopeAreas = Array.isArray(data.scopeAreas) ? data.scopeAreas : [];
  if (scopeAreas.length > 0) {
    w.sectionHeader("SECTION 3 — AFFECTED AREAS");
    w.gap(4);
    // RA-8899: water category and class columns are for water claims only.
    const cols = waterClassification
      ? ["Room / Area", "Material", "Category", "Class", "Area (m²)"]
      : ["Room / Area", "Material", "Area (m²)"];
    const widths = waterClassification
      ? [120, 110, 70, 60, 70]
      : [180, 170, 80];
    w.tableRow(cols, widths, true);
    scopeAreas.forEach((area: any, i: number) => {
      const room = area.roomName ?? area.roomZoneId ?? area.name ?? "—";
      const material = area.material ?? area.primaryMaterial ?? "—";
      const size = area.area ?? area.affectedSquareFootage ?? "—";
      w.tableRow(
        waterClassification
          ? [
              room,
              material,
              area.category ? `Cat ${area.category}` : "—",
              area.class ?? area.damageClass ?? "—",
              size,
            ]
          : [room, material, size],
        widths,
        false,
        i % 2 === 1,
      );
    });
    w.gap(8);
  }

  // ── SECTION 4: Moisture Readings (AS-IICRC S500:2025 §10) ──────────────────────────────
  const moistureArr = Array.isArray(data.moistureReadings)
    ? data.moistureReadings
    : data.moistureReadings && typeof data.moistureReadings === "object"
      ? Object.values(data.moistureReadings as Record<string, any>)
      : [];

  // RA-8899: Sections 4 to 6 are S500 water sections; a non-water claim
  // profile does not print them, whatever is stored.
  if (waterClassification && moistureArr.length > 0) {
    w.sectionHeader(`SECTION 4 — MOISTURE READINGS (${water} §10)`);
    w.gap(2);
    w.text(
      `Moisture content measured using calibrated moisture meter equipment. Reference standard: ${water} §10.`,
      {
        size: 8,
        color: C_MUTED,
        maxWidth: COL_W,
      },
    );
    w.gap(4);
    const mCols = [
      "Location / Room",
      "Material",
      data.clientCopy ? "Reading" : "Reading (%)",
      "Threshold",
      "Status",
      "Date",
    ];
    const mWidths = [100, 90, 65, 65, 65, 68];
    w.tableRow(mCols, mWidths, true);
    // RA-8508: each row's goal and status come from the owner (the job's
    // reference reading first, then the guide), the same goal Section 9 prints.
    const rowReferences = pickReferenceReadings(pdfReferenceCandidates(moistureArr));
    moistureArr.forEach((r: any, i: number) => {
      const val = r.moistureLevel ?? r.value ?? r.reading ?? r.moisture ?? "";
      const rowGoal = moistureRowGoal(
        {
          material: r.material ?? r.materialType,
          surfaceType: r.surfaceType,
          moistureLevel: val,
          isBaseline: r.isBaseline,
          unit: r.unit,
        },
        rowReferences,
      );
      const status = rowGoal.status;
      const [reading, threshold, verdict] = data.clientCopy
        ? [r.readingText, r.goalText, r.status]
        : [val ? `${val}%` : "—", rowGoal.goalText, status];
      w.tableRow(
        [
          r.location ?? r.room ?? r.roomZoneId ?? "—",
          r.material ?? r.materialType ?? "—",
          reading,
          threshold,
          verdict,
          r.date
            ? day(r.date)
            : r.readingDate
              ? day(r.readingDate)
              : "—",
        ],
        mWidths,
        false,
        i % 2 === 1,
      );
    });
    w.gap(4);
    w.text(
      "Drying goal: the reference reading from unaffected like material in the same building where one was recorded, otherwise a guide value (see Section 9).",
      {
        size: 8,
        color: C_MUTED,
        maxWidth: COL_W,
      },
    );
    w.gap(8);
  }

  // ── SECTION 5: Equipment Deployment Log (AS-IICRC S500:2025 §6) ─────────────────────
  // RA-8281 B1 round 13: read by the one reader of the stored value.
  const eqArr = readEquipmentDeploymentLog(data.equipmentSelection);

  if (waterClassification && eqArr.length > 0) {
    w.sectionHeader(`SECTION 5 — EQUIPMENT DEPLOYMENT LOG (${water} §6)`);
    w.gap(4);
    const eCols = [
      "Equipment Type",
      "Brand / Model",
      "Serial No.",
      "Location",
      "Date Placed",
    ];
    const eWidths = [110, 100, 90, 100, 95];
    w.tableRow(eCols, eWidths, true);
    eqArr.forEach((row, i: number) => {
      w.tableRow(
        [
          row.type ?? "—",
          row.brandModel ?? "—",
          row.serial ?? "—",
          row.location ?? "—",
          row.date ? day(row.date) : "—",
        ],
        eWidths,
        false,
        i % 2 === 1,
      );
    });
    w.gap(8);
  }

  // ── SECTION 6: Psychrometric Data (AS-IICRC S500:2025 §5) ────────────────────────────
  const psychArr = Array.isArray(data.psychrometricReadings)
    ? data.psychrometricReadings
    : (data.psychrometricAssessment?.readings ?? []);

  if (waterClassification && psychArr.length > 0) {
    w.sectionHeader(`SECTION 6 — PSYCHROMETRIC CONDITIONS (${water} §5)`);
    w.gap(4);
    const pCols = [
      "Location",
      "Temp (°C)",
      "RH (%)",
      "GPP",
      "Dew Point",
      "Date",
    ];
    const pWidths = [100, 65, 55, 55, 70, 90];
    w.tableRow(pCols, pWidths, true);
    psychArr.forEach((r: any, i: number) => {
      w.tableRow(
        [
          r.location ?? r.room ?? "—",
          r.temperature ?? r.temp ?? "—",
          r.relativeHumidity ?? r.rh ?? r.humidity ?? "—",
          r.gramsPerPound ?? r.gpp ?? "—",
          r.dewPoint ?? r.dew ?? "—",
          r.date ? day(r.date) : "—",
        ],
        pWidths,
        false,
        i % 2 === 1,
      );
    });
    w.gap(8);
  }

  // ── SECTION 6A: Sampling & Laboratory Results (RA-7686) ─────────────────────
  // Mould jobs only. Empty fields print "Not tested"; no automatic pass/fail.
  if (shouldPrintMouldLabResults(data.mouldAssessment, data.claimType)) {
    w.sectionHeader("SECTION 6A - Sampling & laboratory results");
    w.gap(4);
    for (const [label, value] of mouldLabResultRows(data.mouldAssessment)) {
      w.kv(label, value, 170);
    }
    w.gap(8);

    // ── SECTION 6B: Independent verification handoff (RA-8373) ──────────────
    // Derived from the record above; the generator persists nothing. No
    // reviewer record is stored yet, so reviewer items print as outstanding.
    // Tenancy is the PDF route's job (resolveReportFinancialReach) before this
    // generator is called.
    const handoff = buildVerificationHandoff({
      tenancy: "asserted_by_caller",
      restorer: { organizationId: null, userIds: [] },
      assessment: data.mouldAssessment,
      reviewer: null,
    });
    if (handoff.ok) {
      w.sectionHeader("SECTION 6B - Independent verification handoff");
      w.gap(4);
      w.text(handoff.notice, { size: 9, color: C_MUTED });
      w.gap(4);
      for (const [label, value] of verificationHandoffRows(handoff)) {
        w.kv(label, value, 170);
      }
      w.gap(8);
    }
  }

  // ── SECTION 6D: Site safety (RA-8592) ──────────────────────────────────────
  // Safety facts the technician recorded. A flag prints only when raised: the
  // schema defaults these to false, so false is not a recorded "no".
  const safetyRows = stormSafetyRows(data.stormAssessment);
  if (safetyRows.length > 0) {
    w.sectionHeader("SECTION 6D - Site safety");
    w.gap(4);
    for (const [label, value] of safetyRows) w.kv(label, value, 170);
    w.gap(8);
  }

  // ── SECTION 6E: Storm assessment (RA-8592) ─────────────────────────────────
  // Only the fields that were filled; an absent record prints nothing.
  const stormRows = stormFindingRows(data.stormAssessment);
  if (stormRows.length > 0) {
    w.sectionHeader("SECTION 6E - Storm assessment");
    w.gap(4);
    for (const [label, value] of stormRows) w.kv(label, value, 170);
    w.gap(8);
  }

  // ── SECTION 6C: Room observations (RA-7694) ─────────────────────────────────
  // Odour, visible growth and staining per room, on any job type. Printed only
  // when something was recorded; each line states what it rests on.
  if (shouldPrintRoomObservations(data.roomObservations)) {
    w.sectionHeader("SECTION 6C - Room observations");
    w.gap(4);
    w.text(ROOM_OBSERVATIONS_NOTICE, {
      size: 8,
      color: C_MUTED,
      maxWidth: COL_W,
    });
    w.gap(4);
    for (const group of roomObservationGroups(data.roomObservations)) {
      w.ensureSpace(40);
      w.text(group.room, { size: 10, bold: true, color: C_NAVY, maxWidth: COL_W });
      for (const [label, value] of group.rows) {
        w.kv(label, value, 110);
      }
      w.gap(4);
    }
    const omitted = roomObservationsOmittedNotice(data.roomObservationsOmitted);
    if (omitted) {
      w.text(omitted, { size: 8, color: C_MUTED, maxWidth: COL_W });
    }
    w.gap(4);
  }

  // ── SECTION 7: Inspection Report Narrative ───────────────────────────────────
  if (data.detailedReport) {
    // New page for the narrative — it may be long
    w.newPage();
    pageNum++;
    drawPageHeader(w, reportNum, pageNum, themeRgb, pdfStandard, country);
    drawPageFooter(w, themeRgb, pdfStandard, country);
    w.y = A4_H - 60;

    w.sectionHeader("SECTION 7 — PROFESSIONAL INSPECTION REPORT NARRATIVE");
    w.gap(4);

    const lines = data.detailedReport
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n")
      .split("\n");

    for (const raw of lines) {
      const line = raw.trim();
      if (!line) {
        w.gap(5);
        continue;
      }
      if (line.startsWith("# ")) {
        w.gap(4);
        w.text(line.slice(2), {
          size: 13,
          bold: true,
          color: C_NAVY,
          maxWidth: COL_W,
        });
        w.gap(2);
      } else if (line.startsWith("## ")) {
        w.gap(4);
        w.text(line.slice(3), {
          size: 11,
          bold: true,
          color: C_NAVY,
          maxWidth: COL_W,
        });
        w.gap(2);
      } else if (line.startsWith("### ")) {
        w.gap(3);
        w.text(line.slice(4), {
          size: 10,
          bold: true,
          color: C_TEXT,
          maxWidth: COL_W,
        });
      } else if (
        line.startsWith("**") &&
        line.endsWith("**") &&
        line.length > 4
      ) {
        w.text(line.replace(/\*\*/g, ""), {
          size: 9,
          bold: true,
          maxWidth: COL_W,
        });
      } else {
        w.text(line, { size: 9, maxWidth: COL_W });
      }
    }
    w.gap(8);
  }

  // ── SECTION 8: Scope of Works Summary ───────────────────────────────────────
  if (data.scopeOfWorksDocument) {
    w.ensureSpace(40);
    w.sectionHeader("SECTION 8 — SCOPE OF WORKS SUMMARY");
    w.gap(4);
    const scopeLines = data.scopeOfWorksDocument
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n")
      .split("\n");
    for (const raw of scopeLines.slice(0, 60)) {
      // cap at 60 lines in PDF
      const line = raw.trim();
      if (!line) {
        w.gap(4);
        continue;
      }
      if (line.startsWith("#")) {
        w.text(line.replace(/^#+\s*/, ""), {
          size: 9,
          bold: true,
          color: C_NAVY,
          maxWidth: COL_W,
        });
      } else {
        w.text(line, { size: 9, maxWidth: COL_W });
      }
    }
    if (data.totalCost != null) {
      w.gap(6);
      w.rule(C_CYAN);
      w.kv("Estimated Total Cost (excl. GST):", fmtCurrency(data.totalCost));
    }
    w.gap(8);
  }

  // ── SECTION 8, client copy: work to be done and price (RA-8847) ─────────────
  const work = data.clientWork;
  if (work) {
    w.ensureSpace(40);
    w.sectionHeader("SECTION 8 — WORK TO BE DONE AND PRICE");
    w.gap(4);
    // A comma: the PDF fonts' text clean-up drops a dash used as a separator.
    const amount = (q: number | null, unit: string | null) =>
      q == null ? "" : `, ${q} ${unit ?? ""}`.trimEnd();
    for (const item of work.items) {
      w.text(`- ${item.description}${amount(item.quantity, item.unit)}`, {
        size: 9,
        maxWidth: COL_W,
      });
    }
    w.ensureSpace(40); // the rule and the total stay on one page
    w.gap(6);
    w.rule(C_CYAN);
    w.gap(6); // a rule leaves too little room for the line of text under it
    w.kv(
      "Estimated Total:",
      work.totalCost == null ? "To be confirmed" : fmtCurrency(work.totalCost),
    );
    w.gap(8);
  }

  // ── SECTION 9: Drying goal basis (RA-8508) ─────────────────────────────────
  // The goal for each material is the job's reference reading from unaffected
  // like material. Guide values have no cited source and are labelled as such.
  // RA-8899: drying goals are a water claim's section only.
  if (waterClassification) {
    w.ensureSpace(80);
    w.sectionHeader("SECTION 9 — DRYING GOAL BASIS");
    w.gap(4);
    // One row per material with a reference reading, plus a guide row for each
    // monitored material without one (owner: dryingGoalTableRows).
    const goalRows = dryingGoalTableRows(pdfReferenceCandidates(moistureArr));
    const anyReference = goalRows.some((g) => g.basis === "reference");
    w.tableRow(["Material", "Drying goal", "Basis"], [170, 120, 160], true);
    goalRows.forEach((g, i) => {
      w.tableRow(
        [
          // RA-8517: capitalised as in Section 4 (the owner returns lower-case keys).
          sanitise(g.material.charAt(0).toUpperCase() + g.material.slice(1)),
          `≤${g.target}% MC`,
          g.basis === "reference" ? "Reference reading" : MOISTURE_GUIDE_LABEL,
        ],
        [170, 120, 160],
        false,
        i % 2 === 1,
      );
    });
    w.gap(4);
    w.text(
      anyReference
        ? `Reference readings were taken on unaffected like material in the same building. ${MOISTURE_GUIDE_HINT.replace("Replace it with", "Materials without one use a guide value; replace it with")}`
        : `No reference reading was recorded. The values above are a starting guide only and are not a published standard. ${MOISTURE_GUIDE_HINT.replace("Replace it with a reference reading", "Replace them with reference readings")}`,
      { size: 8, color: C_MUTED, maxWidth: COL_W },
    );
    w.gap(8);
  }

  // ── SECTION 10: Signed Declaration ───────────────────────────────────────────
  w.ensureSpace(100);
  w.sectionHeader("SECTION 10 — PROFESSIONAL DECLARATION");
  const standardsOf = country === "NZ" ? "New Zealand" : "Australian";
  w.gap(6);
  w.text(
    waterClassification
      ? "I declare that the information contained in this report is accurate and complete to the best of my " +
          "knowledge, and that all restoration work has been, or will be, carried out with reference to " +
          `${water} and applicable ${standardsOf} standards. This report has been prepared for insurance claims purposes.`
      : "I declare that the information contained in this report is accurate and complete to the best of my " +
          "knowledge, and that all restoration work has been, or will be, carried out with reference to " +
          `${pdfStandard ? customerStandardDesignation(pdfStandard, country) : "the applicable IICRC standard"} and applicable ` +
          `${standardsOf} standards. This report has been prepared for insurance claims purposes.`,
    { size: 9, maxWidth: COL_W },
  );
  w.gap(16);

  // Signature block
  const sigY = w.y;
  w.page.drawLine({
    start: { x: MARGIN, y: sigY },
    end: { x: MARGIN + 180, y: sigY },
    thickness: 0.75,
    color: C_TEXT,
  });
  w.page.drawLine({
    start: { x: MARGIN + 220, y: sigY },
    end: { x: MARGIN + 420, y: sigY },
    thickness: 0.75,
    color: C_TEXT,
  });
  w.y -= 5;
  w.page.drawText("Technician Signature", {
    x: MARGIN,
    y: w.y,
    size: 8,
    font: regular,
    color: C_MUTED,
  });
  w.page.drawText("Date", {
    x: MARGIN + 220,
    y: w.y,
    size: 8,
    font: regular,
    color: C_MUTED,
  });
  w.y -= LINE;
  w.gap(4);
  w.page.drawText(sanitise(data.user?.name ?? techName), {
    x: MARGIN,
    y: w.y,
    size: 9,
    font: bold,
    color: C_TEXT,
  });
  w.y -= LINE;
  if (data.user?.businessName) {
    w.page.drawText(sanitise(data.user.businessName), {
      x: MARGIN,
      y: w.y,
      size: 8,
      font: regular,
      color: C_MUTED,
    });
    w.y -= LINE;
  }

  // Apply headers/footers to all pages
  const pages = doc.getPages();
  pages.forEach((p, i) => {
    if (i > 0) {
      // Subsequent pages already have header/footer drawn — nothing to do
      // (they're drawn at newPage time)
    }
    if (options.showAiDraftWatermark) {
      drawAiOwnershipWatermark(p, bold);
    }
  });

  return doc.save();
}
