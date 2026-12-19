/**
 * RestoreAssist document kit: the content blocks (RA-9032). Prose, the
 * standards rail, the evidence plate, the fact grid, the authority block and
 * the footer. Every word they draw comes from the renderer; the blocks only
 * place it, and report what they could not draw faithfully.
 *
 * Each growing block has a `measure*` twin that runs the same layout with no
 * page and draws nothing, so a renderer can break the page first.
 */

import type { PDFFont, PDFImage, PDFPage } from "pdf-lib";
import type { BrandColours } from "../contrast";
import type { Degradation } from "../render-event";
import { PALETTE, TYPE_SCALE } from "../tokens";
import {
  COLUMN,
  layoutText,
  leading,
  mergeDegraded,
  toPdfColour,
  type Drawn,
  type KitFonts,
  type TextLine,
} from "./base";

type Tone = "ink" | "muted";

/** Draw laid-out lines down from `top`; returns the height used. `page` null measures only. */
function paintLines(
  page: PDFPage | null,
  lines: TextLine[],
  opts: { x: number; top: number; baseSize: number; font: PDFFont; tone: Tone },
): number {
  const step = leading(opts.baseSize);
  lines.forEach((line, i) => {
    page?.drawText(line.text, {
      x: opts.x,
      y: opts.top - opts.baseSize - i * step,
      size: line.size,
      font: opts.font,
      color: toPdfColour(PALETTE[opts.tone]),
    });
  });
  return lines.length * step;
}

/** Lay out and draw one text run; returns height and degradations. */
function paintText(
  page: PDFPage | null,
  value: unknown,
  opts: { x: number; top: number; width: number; size: number; font: PDFFont; tone: Tone },
): Drawn {
  const { lines, degraded } = layoutText(value, opts.font, opts.size, opts.width);
  const height = paintLines(page, lines, { x: opts.x, top: opts.top, baseSize: opts.size, font: opts.font, tone: opts.tone });
  return { height, degraded };
}

export interface ProseOptions {
  x: number;
  top: number;
  width: number;
  text: string;
  size?: number;
  bold?: boolean;
}

function prose(page: PDFPage | null, fonts: KitFonts, opts: ProseOptions): Drawn {
  return paintText(page, opts.text, {
    x: opts.x,
    top: opts.top,
    width: opts.width,
    size: opts.size ?? TYPE_SCALE.body,
    font: opts.bold ? fonts.sansBold : fonts.sans,
    tone: "ink",
  });
}

/** A paragraph or heading in the prose face. */
export function drawProse(page: PDFPage, fonts: KitFonts, opts: ProseOptions): Drawn {
  return prose(page, fonts, opts);
}
export function measureProse(fonts: KitFonts, opts: ProseOptions): Drawn {
  return prose(null, fonts, opts);
}

export interface RailEntry {
  /** First line, in ink: a standard, an evidence range, a meter. */
  head: string;
  /** Optional second line, muted: what the head refers to. */
  note?: string;
}

export interface RailOptions {
  x: number;
  top: number;
  entries: RailEntry[];
  brand: BrandColours;
  minHeight?: number;
}

function rail(page: PDFPage | null, fonts: KitFonts, opts: RailOptions): Drawn {
  const size = TYPE_SCALE.caption;
  const textX = opts.x + COLUMN.railLine + COLUMN.railGap;
  const width = COLUMN.railWidth - COLUMN.railLine - COLUMN.railGap;
  let used = 0;
  const degraded: Degradation[][] = [];
  opts.entries.forEach((entry, i) => {
    if (i > 0) used += size * 1.8;
    const head = paintText(page, entry.head, { x: textX, top: opts.top - used, width, size, font: fonts.mono, tone: "ink" });
    used += head.height;
    degraded.push(head.degraded);
    if (entry.note) {
      const note = paintText(page, entry.note, { x: textX, top: opts.top - used, width, size, font: fonts.mono, tone: "muted" });
      used += note.height;
      degraded.push(note.degraded);
    }
  });
  const height = Math.max(used, opts.minHeight ?? 0);
  page?.drawRectangle({
    x: opts.x,
    y: opts.top - height,
    width: COLUMN.railLine,
    height,
    color: toPdfColour(opts.brand.mark),
  });
  return { height, degraded: mergeDegraded(...degraded) };
}

/**
 * The standards rail: citations, evidence numbers and record sources in a
 * right-hand margin, behind a brand-coloured line. The line is a mark, so it
 * takes the brand mark colour; the text stays ink and muted.
 */
export function drawRail(page: PDFPage, fonts: KitFonts, opts: RailOptions): Drawn {
  return rail(page, fonts, opts);
}
export function measureRail(fonts: KitFonts, opts: RailOptions): Drawn {
  return rail(null, fonts, opts);
}

export interface PlateOptions {
  x: number;
  top: number;
  width: number;
  plateId: string;
  title: string;
  meta?: string;
  frameHeight: number;
  image?: PDFImage | null;
}

function plate(page: PDFPage | null, fonts: KitFonts, opts: PlateOptions): Drawn {
  const size = TYPE_SCALE.caption + 0.75;
  const caption = paintText(page, `${opts.plateId} · ${opts.title}`, {
    x: opts.x,
    top: opts.top,
    width: opts.width,
    size,
    font: fonts.monoBold,
    tone: "ink",
  });
  let used = caption.height;
  const parts: Degradation[][] = [caption.degraded];
  if (opts.meta) {
    const meta = paintText(page, opts.meta, { x: opts.x, top: opts.top - used, width: opts.width, size, font: fonts.mono, tone: "muted" });
    used += meta.height;
    parts.push(meta.degraded);
  }
  used += 4.5;
  const frameTop = opts.top - used;
  page?.drawRectangle({
    x: opts.x,
    y: frameTop - opts.frameHeight,
    width: opts.width,
    height: opts.frameHeight,
    color: toPdfColour(PALETTE.panel),
  });
  if (opts.image) {
    const scale = Math.min(opts.width / opts.image.width, opts.frameHeight / opts.image.height);
    const w = opts.image.width * scale;
    const h = opts.image.height * scale;
    page?.drawImage(opts.image, {
      x: opts.x + (opts.width - w) / 2,
      y: frameTop - opts.frameHeight + (opts.frameHeight - h) / 2,
      width: w,
      height: h,
    });
  } else {
    parts.push([{ part: "photo", reason: "absent" }]);
  }
  return { height: used + opts.frameHeight, degraded: mergeDegraded(...parts) };
}

/**
 * An evidence plate: the caption sits above the photo so the two never split
 * across a page break. An absent photo leaves a plain frame and is reported as
 * `photo/absent`, so a blank plate never passes as evidence unnoticed.
 */
export function drawPlate(page: PDFPage, fonts: KitFonts, opts: PlateOptions): Drawn {
  return plate(page, fonts, opts);
}
export function measurePlate(fonts: KitFonts, opts: PlateOptions): Drawn {
  return plate(null, fonts, opts);
}

export interface Fact {
  label: string;
  value: string;
}

export interface FactGridOptions {
  x: number;
  top: number;
  width: number;
  columns: number;
  facts: Fact[];
}

function factGrid(page: PDFPage | null, fonts: KitFonts, opts: FactGridOptions): Drawn {
  if (!Number.isInteger(opts.columns) || opts.columns < 1) {
    throw new RangeError(`fact grid columns must be a positive integer, got ${String(opts.columns)}`);
  }
  const labelSize = TYPE_SCALE.caption;
  const valueSize = TYPE_SCALE.lead;
  const pad = 9;
  const cellWidth = opts.width / opts.columns;
  const textWidth = cellWidth - pad * 2;
  const rule = toPdfColour(PALETTE.rule);
  const parts: Degradation[][] = [];
  page?.drawLine({
    start: { x: opts.x, y: opts.top },
    end: { x: opts.x + opts.width, y: opts.top },
    thickness: 1.1,
    color: toPdfColour(PALETTE.ink),
  });
  let rowTop = opts.top;
  for (let start = 0; start < opts.facts.length; start += opts.columns) {
    const row = opts.facts.slice(start, start + opts.columns);
    const cells = row.map((fact) => ({
      label: layoutText(fact.label, fonts.mono, labelSize, textWidth),
      value: layoutText(fact.value, fonts.sansBold, valueSize, textWidth),
    }));
    const rowHeight =
      pad * 2 +
      Math.max(...cells.map((c) => c.label.lines.length * leading(labelSize) + 3 + c.value.lines.length * leading(valueSize)));
    cells.forEach((cell, col) => {
      const cellX = opts.x + col * cellWidth;
      const textX = col === 0 ? cellX : cellX + pad;
      const used = paintLines(page, cell.label.lines, { x: textX, top: rowTop - pad, baseSize: labelSize, font: fonts.mono, tone: "muted" });
      paintLines(page, cell.value.lines, { x: textX, top: rowTop - pad - used - 3, baseSize: valueSize, font: fonts.sansBold, tone: "ink" });
      parts.push(cell.label.degraded, cell.value.degraded);
      if (col < opts.columns - 1) {
        page?.drawLine({
          start: { x: cellX + cellWidth, y: rowTop },
          end: { x: cellX + cellWidth, y: rowTop - rowHeight },
          thickness: 0.75,
          color: rule,
        });
      }
    });
    rowTop -= rowHeight;
    page?.drawLine({
      start: { x: opts.x, y: rowTop },
      end: { x: opts.x + opts.width, y: rowTop },
      thickness: 0.75,
      color: rule,
    });
  }
  return { height: opts.top - rowTop, degraded: mergeDegraded(...parts) };
}

/**
 * The fact grid on a cover: label above value, in rows of `columns`, between a
 * heavy ink rule on top and hairlines between cells.
 */
export function drawFactGrid(page: PDFPage, fonts: KitFonts, opts: FactGridOptions): Drawn {
  return factGrid(page, fonts, opts);
}
export function measureFactGrid(fonts: KitFonts, opts: FactGridOptions): Drawn {
  return factGrid(null, fonts, opts);
}

export interface Signatory {
  /** Name and role, e.g. "Alex Example · Owner". */
  name: string;
  /** When and how it was signed, one or two lines. */
  lines: string[];
  signature?: PDFImage | null;
}

export interface AuthorityOptions {
  x: number;
  top: number;
  width: number;
  signatories: Signatory[];
}

const SIGNATURE_FRAME = 40;

function authority(page: PDFPage | null, fonts: KitFonts, opts: AuthorityOptions): Drawn {
  const gap = 21;
  const count = Math.max(opts.signatories.length, 1);
  const colWidth = (opts.width - gap * (count - 1)) / count;
  const parts: Degradation[][] = [];
  let tallest = 0;
  opts.signatories.forEach((s, i) => {
    const x = opts.x + i * (colWidth + gap);
    page?.drawRectangle({
      x,
      y: opts.top - SIGNATURE_FRAME,
      width: colWidth,
      height: SIGNATURE_FRAME,
      color: toPdfColour(PALETTE.paper),
      borderColor: toPdfColour(PALETTE.rule),
      borderWidth: 0.75,
    });
    if (s.signature) {
      const scale = Math.min((colWidth - 8) / s.signature.width, (SIGNATURE_FRAME - 8) / s.signature.height);
      const w = s.signature.width * scale;
      const h = s.signature.height * scale;
      page?.drawImage(s.signature, {
        x: x + (colWidth - w) / 2,
        y: opts.top - SIGNATURE_FRAME + (SIGNATURE_FRAME - h) / 2,
        width: w,
        height: h,
      });
    } else {
      parts.push([{ part: "signature", reason: "absent" }]);
    }
    page?.drawLine({
      start: { x, y: opts.top - SIGNATURE_FRAME - 1 },
      end: { x: x + colWidth, y: opts.top - SIGNATURE_FRAME - 1 },
      thickness: 1.1,
      color: toPdfColour(PALETTE.ink),
    });
    let used = SIGNATURE_FRAME + 6;
    const name = paintText(page, s.name, { x, top: opts.top - used, width: colWidth, size: TYPE_SCALE.body, font: fonts.sansBold, tone: "ink" });
    used += name.height;
    parts.push(name.degraded);
    for (const line of s.lines) {
      const drawn = paintText(page, line, { x, top: opts.top - used, width: colWidth, size: TYPE_SCALE.caption, font: fonts.mono, tone: "muted" });
      used += drawn.height;
      parts.push(drawn.degraded);
    }
    tallest = Math.max(tallest, used);
  });
  return { height: tallest, degraded: mergeDegraded(...parts) };
}

/**
 * The authority block: one column per signatory with the signature, the name
 * and role, then when and how it was signed. An absent signature leaves a
 * plain frame, is never invented, and is reported as `signature/absent`.
 */
export function drawAuthorityBlock(page: PDFPage, fonts: KitFonts, opts: AuthorityOptions): Drawn {
  return authority(page, fonts, opts);
}
export function measureAuthorityBlock(fonts: KitFonts, opts: AuthorityOptions): Drawn {
  return authority(null, fonts, opts);
}

export interface FooterOptions {
  x: number;
  bottom: number;
  width: number;
  left?: string;
  centre?: string;
  right?: string;
}

const FOOTER_GAP = 9;

/**
 * The page footer: a hairline, then up to three captions (left, centre,
 * right). `bottom` is the baseline of the lowest caption line. When the centre
 * caption would meet the left or right one, it moves to a line of its own
 * above them, so captions never overlap.
 */
export function drawFooter(page: PDFPage, fonts: KitFonts, opts: FooterOptions): Drawn {
  const size = TYPE_SCALE.caption;
  const lane = (opts.width - FOOTER_GAP * 2) / 2;
  const left = layoutText(opts.left, fonts.mono, size, lane);
  const right = layoutText(opts.right, fonts.mono, size, lane);
  const centre = layoutText(opts.centre, fonts.mono, size, opts.width);
  const width = (lines: TextLine[]) => Math.max(0, ...lines.map((l) => fonts.mono.widthOfTextAtSize(l.text, l.size)));
  const leftW = width(left.lines);
  const rightW = width(right.lines);
  const centreW = width(centre.lines);
  const centreX = opts.x + (opts.width - centreW) / 2;
  const sideLines = Math.max(left.lines.length, right.lines.length, 0);
  const collides =
    centre.lines.length > 0 &&
    (sideLines > 0 &&
      (opts.x + leftW + FOOTER_GAP > centreX || centreX + centreW + FOOTER_GAP > opts.x + opts.width - rightW));
  const step = leading(size);
  const sideTop = opts.bottom + size + (sideLines - 1) * step;
  const centreTop = collides ? sideTop + centre.lines.length * step : opts.bottom + size + (centre.lines.length - 1) * step;
  const top = Math.max(sideTop, centreTop, opts.bottom + size);
  const ruleY = top + 7.5;
  page.drawLine({
    start: { x: opts.x, y: ruleY },
    end: { x: opts.x + opts.width, y: ruleY },
    thickness: 0.75,
    color: toPdfColour(PALETTE.rule),
  });
  paintLines(page, left.lines, { x: opts.x, top: sideTop, baseSize: size, font: fonts.mono, tone: "muted" });
  paintLines(page, right.lines, { x: opts.x + opts.width - rightW, top: sideTop, baseSize: size, font: fonts.mono, tone: "muted" });
  paintLines(page, centre.lines, { x: centreX, top: centreTop, baseSize: size, font: fonts.mono, tone: "muted" });
  return { height: ruleY - opts.bottom, degraded: mergeDegraded(left.degraded, right.degraded, centre.degraded) };
}
