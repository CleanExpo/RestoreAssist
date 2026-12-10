/**
 * RestoreAssist document kit: the status label, the job thread and the state
 * marks (RA-9032). These marks make a page the job's record: where the job
 * is, whether the document is final, and the state of a reading. Each is
 * told by a word or a shape as well as colour, so it survives a pale brand
 * colour and black-and-white printing.
 */

import type { PDFPage } from "pdf-lib";
import type { BrandColours } from "../contrast";
import { PALETTE, TYPE_SCALE } from "../tokens";
import { layoutText, leading, toPdfColour, type Drawn, type KitFonts } from "./base";
import { THREAD_ENDS, threadCaption, type DocumentStatus, type JobStep } from "./labels";

const STATUS_SIZE = 8;
const STATUS_PAD_X = 5.5;
const STATUS_PAD_Y = 2.5;
const STATUS_BORDER = 1.1;

export interface StatusLabelOptions {
  x: number;
  top: number;
  status: DocumentStatus;
  align?: "left" | "right";
}

/**
 * PRELIMINARY or FINAL, boxed, in ink. It takes no colour: the status label is
 * never the brand colour, whatever the contractor stores.
 */
export function drawStatusLabel(
  page: PDFPage,
  fonts: KitFonts,
  opts: StatusLabelOptions,
): Drawn & { width: number } {
  const text = opts.status;
  const width = fonts.mono.widthOfTextAtSize(text, STATUS_SIZE) + STATUS_PAD_X * 2;
  const height = STATUS_SIZE + STATUS_PAD_Y * 2;
  const left = opts.align === "right" ? opts.x - width : opts.x;
  const ink = toPdfColour(PALETTE.ink);
  page.drawRectangle({
    x: left,
    y: opts.top - height,
    width,
    height,
    borderColor: ink,
    borderWidth: STATUS_BORDER,
  });
  page.drawText(text, {
    x: left + STATUS_PAD_X,
    y: opts.top - height + STATUS_PAD_Y + 1.5,
    size: STATUS_SIZE,
    font: fonts.mono,
    color: ink,
  });
  return { width, height, degraded: [] };
}

const THREAD_GAP = 2.25;
const THREAD_BAR = { cover: 3.75, running: 2.25 } as const;
const THREAD_CURRENT_COVER = 7.5;
/** Ink outline on the current step: its cue besides colour. */
export const THREAD_OUTLINE = 0.75;

export interface JobThreadOptions {
  x: number;
  top: number;
  width: number;
  step: JobStep;
  brand: BrandColours;
  variant: "cover" | "running";
}

/** Left edge of bar `step` (1 to 10) for a thread of `width` at `x`. */
export function threadBarX(x: number, width: number, step: number): number {
  const barWidth = (width - THREAD_GAP * 9) / 10;
  return x + (step - 1) * (barWidth + THREAD_GAP);
}

/**
 * The job thread: ten steps across the page. Earlier steps are ink, this
 * document's step is the brand mark colour with an ink outline, later steps are
 * the rule tone. The outline marks the current step even when the brand colour
 * is white or pale. The cover variant is taller and carries its captions; the
 * running variant sits under each page header.
 */
export function drawJobThread(page: PDFPage, fonts: KitFonts, opts: JobThreadOptions): Drawn {
  if (!Number.isInteger(opts.step) || opts.step < 1 || opts.step > 10) {
    throw new RangeError(`job thread step must be 1 to 10, got ${String(opts.step)}`);
  }
  const barWidth = (opts.width - THREAD_GAP * 9) / 10;
  const base = THREAD_BAR[opts.variant];
  const currentHeight = opts.variant === "cover" ? THREAD_CURRENT_COVER : base;
  const barsBottom = opts.top - currentHeight;
  for (let i = 1; i <= 10; i++) {
    const current = i === opts.step;
    const tone = current ? opts.brand.mark : i < opts.step ? PALETTE.ink : PALETTE.rule;
    page.drawRectangle({
      x: threadBarX(opts.x, opts.width, i),
      y: barsBottom,
      width: barWidth,
      height: current ? currentHeight : base,
      color: toPdfColour(tone),
      ...(current ? { borderColor: toPdfColour(PALETTE.ink), borderWidth: THREAD_OUTLINE } : {}),
    });
  }
  if (opts.variant === "running") return { height: currentHeight, degraded: [] };

  const size = TYPE_SCALE.caption;
  const baseline = barsBottom - 4.5 - size;
  const muted = toPdfColour(PALETTE.muted);
  page.drawText(THREAD_ENDS.start, { x: opts.x, y: baseline, size, font: fonts.mono, color: muted });
  const caption = threadCaption(opts.step);
  const captionWidth = fonts.monoBold.widthOfTextAtSize(caption, size);
  page.drawText(caption, {
    x: opts.x + (opts.width - captionWidth) / 2,
    y: baseline,
    size,
    font: fonts.monoBold,
    color: toPdfColour(opts.brand.text),
  });
  const endWidth = fonts.mono.widthOfTextAtSize(THREAD_ENDS.end, size);
  page.drawText(THREAD_ENDS.end, {
    x: opts.x + opts.width - endWidth,
    y: baseline,
    size,
    font: fonts.mono,
    color: muted,
  });
  return { height: opts.top - baseline + 2, degraded: [] };
}

export type StateFill = "full" | "half" | "none";

export interface StateMarkOptions {
  cx: number;
  cy: number;
  radius: number;
  fill: StateFill;
}

/**
 * A reading's state as a vector circle: full, half or empty. Drawn as shapes
 * because the standard fonts cannot encode the circle characters, and always
 * beside a word.
 */
export function drawStateMark(page: PDFPage, opts: StateMarkOptions): void {
  const ink = toPdfColour(PALETTE.ink);
  const r = opts.radius;
  if (opts.fill === "full") {
    page.drawCircle({ x: opts.cx, y: opts.cy, size: r, color: ink });
    return;
  }
  if (opts.fill === "half") {
    // Left half filled: an arc from the top, round the left side, to the bottom.
    page.drawSvgPath(`M 0 ${-r} A ${r} ${r} 0 0 0 0 ${r} Z`, { x: opts.cx, y: opts.cy, color: ink });
  }
  page.drawCircle({ x: opts.cx, y: opts.cy, size: r, borderColor: ink, borderWidth: 0.75 });
}

export interface StateCellOptions {
  x: number;
  baseline: number;
  fill: StateFill;
  word: string;
  /** Room for the mark and its word; a longer word wraps or shrinks inside it. */
  maxWidth: number;
  size?: number;
}

/** A state mark followed by its word, e.g. a full circle then "Wet". */
export function drawStateCell(page: PDFPage, fonts: KitFonts, opts: StateCellOptions): Drawn & { width: number } {
  const size = opts.size ?? TYPE_SCALE.body;
  const radius = size * 0.32;
  drawStateMark(page, { cx: opts.x + radius, cy: opts.baseline + size * 0.33, radius, fill: opts.fill });
  const wordX = opts.x + radius * 2 + size * 0.4;
  const { lines, degraded } = layoutText(opts.word, fonts.mono, size, opts.maxWidth - (wordX - opts.x));
  const ink = toPdfColour(PALETTE.ink);
  lines.forEach((line, i) => {
    page.drawText(line.text, { x: wordX, y: opts.baseline - i * leading(size), size: line.size, font: fonts.mono, color: ink });
  });
  const widest = Math.max(...lines.map((l) => fonts.mono.widthOfTextAtSize(l.text, l.size)), 0);
  return { width: wordX - opts.x + widest, height: size + (Math.max(lines.length, 1) - 1) * leading(size), degraded };
}
