/**
 * RestoreAssist document kit: what every primitive shares (RA-9032).
 *
 * Primitives draw with pdf-lib and the standard fonts: Helvetica for prose,
 * Courier for codes, captions and readings. The brand typeface is its own later
 * slice.
 *
 * Every primitive takes its top edge and returns `{ height, degraded }`: the
 * height it used, and what it could not draw faithfully (an absent photo or
 * signature, dropped characters, a word too wide for its column). A primitive
 * never loses content silently; the renderer passes `degraded` to the render
 * event. Primitives that can grow also export a measure function that draws
 * nothing, so a renderer can break the page before drawing.
 */

import { rgb, StandardFonts, type Color, type PDFDocument, type PDFFont } from "pdf-lib";
import type { Degradation } from "../render-event";
import type { Rgb } from "../tokens";

export interface KitFonts {
  sans: PDFFont;
  sansBold: PDFFont;
  mono: PDFFont;
  monoBold: PDFFont;
}

export async function embedKitFonts(doc: PDFDocument): Promise<KitFonts> {
  const [sans, sansBold, mono, monoBold] = await Promise.all([
    doc.embedFont(StandardFonts.Helvetica),
    doc.embedFont(StandardFonts.HelveticaBold),
    doc.embedFont(StandardFonts.Courier),
    doc.embedFont(StandardFonts.CourierBold),
  ]);
  return { sans, sansBold, mono, monoBold };
}

/** What every primitive returns. */
export interface Drawn {
  height: number;
  degraded: Degradation[];
}

/** A4 in PDF points. */
export const PAGE = { width: 595.28, height: 841.89 } as const;

/** Column widths, in points, from the canvas specimens (px x 0.75). */
export const COLUMN = {
  margin: 42,
  railWidth: 126,
  railLine: 1.5,
  railGap: 9,
} as const;
/** The rail's text column: the narrowest place the kit draws words. */
export const NARROWEST_TEXT_COLUMN = COLUMN.railWidth - COLUMN.railLine - COLUMN.railGap;

/** Smallest size a too-wide word is shrunk to before it is broken. */
export const MIN_TEXT_SIZE = 5.5;

export function toPdfColour(c: Rgb): Color {
  return rgb(c.r / 255, c.g / 255, c.b / 255);
}

/**
 * Everything the standard fonts' WinAnsi encoding can draw: printable ASCII,
 * Latin-1, and the Windows-1252 extras (the euro sign, dashes, curly quotes and
 * the rest). Anything else (control characters, NZ macrons, emoji) is dropped.
 */
const NOT_WINANSI = /[^\x20-\x7E\xA0-\xFF€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]/gu;

/**
 * Make a value drawable with the standard fonts and count what was lost: line
 * breaks and tabs become one space, characters the fonts cannot encode are
 * dropped and counted, ends are trimmed.
 */
export function pdfSafeCounted(value: unknown): { text: string; dropped: number } {
  if (value == null) return { text: "", dropped: 0 };
  const flat = String(value).replace(/[\r\n\t]+/g, " ");
  const dropped = flat.match(NOT_WINANSI)?.length ?? 0;
  return { text: flat.replace(NOT_WINANSI, "").trim(), dropped };
}

/** `pdfSafeCounted` without the count. */
export function pdfSafe(value: unknown): string {
  return pdfSafeCounted(value).text;
}

export interface TextLine {
  text: string;
  size: number;
}

/**
 * Break text into lines no wider than `maxWidth`, on spaces. A word wider than
 * the column gets a line of its own, drawn smaller to fit; below
 * `MIN_TEXT_SIZE` it is broken between characters at that size and the break
 * is reported, never clipped.
 */
export function layoutText(
  value: unknown,
  font: PDFFont,
  size: number,
  maxWidth: number,
): { lines: TextLine[]; degraded: Degradation[] } {
  // The one owner of "text stays in its column": a column that cannot hold a
  // single character at the floor size is a layout fault, never drawn past.
  if (!(maxWidth > 0)) {
    throw new RangeError(`text column width must be positive, got ${String(maxWidth)}`);
  }
  const { text, dropped } = pdfSafeCounted(value);
  const degraded: Degradation[] = [];
  if (dropped > 0) degraded.push({ part: "text", reason: "dropped-glyphs" });
  const lines: TextLine[] = [];
  let line = "";
  const flush = () => {
    if (line) lines.push({ text: line, size });
    line = "";
  };
  for (const word of text.split(/ +/).filter(Boolean)) {
    const width = font.widthOfTextAtSize(word, size);
    if (width > maxWidth) {
      flush();
      const shrunk = Math.floor(((size * maxWidth) / width) * 100) / 100;
      if (shrunk >= MIN_TEXT_SIZE) {
        lines.push({ text: word, size: shrunk });
        continue;
      }
      let chunk = "";
      for (const ch of word) {
        if (font.widthOfTextAtSize(ch, MIN_TEXT_SIZE) > maxWidth) {
          throw new RangeError(`text column ${maxWidth} pt is narrower than one character at ${MIN_TEXT_SIZE} pt`);
        }
        if (chunk && font.widthOfTextAtSize(chunk + ch, MIN_TEXT_SIZE) > maxWidth) {
          lines.push({ text: chunk, size: MIN_TEXT_SIZE });
          chunk = ch;
        } else {
          chunk += ch;
        }
      }
      if (chunk) lines.push({ text: chunk, size: MIN_TEXT_SIZE });
      if (!degraded.some((d) => d.reason === "broken-token")) {
        degraded.push({ part: "text", reason: "broken-token" });
      }
      continue;
    }
    const candidate = line ? `${line} ${word}` : word;
    if (line && font.widthOfTextAtSize(candidate, size) > maxWidth) {
      flush();
      line = word;
    } else {
      line = candidate;
    }
  }
  flush();
  return { lines, degraded };
}

/** Line advance for a font size: 1.35 times the size, as on the specimens. */
export function leading(size: number): number {
  return size * 1.35;
}

/** Merge degradation lists, keeping one of each part and reason. */
export function mergeDegraded(...lists: Degradation[][]): Degradation[] {
  const seen = new Set<string>();
  const out: Degradation[] = [];
  for (const d of lists.flat()) {
    const key = `${d.part}|${d.reason}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(d);
  }
  return out;
}
