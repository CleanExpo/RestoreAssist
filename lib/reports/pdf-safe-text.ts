/**
 * RA-8775: the one cleaner for text drawn with a standard PDF font.
 *
 * The standard fonts (Helvetica and friends) are WinAnsi: about 220 characters.
 * pdf-lib THROWS on any other character, so one warning sign in a report used
 * to fail the whole export with 500. Every string a route draws must pass
 * through here first.
 *
 * Rules, in order:
 *   1. Comparison operators are spelled out (`preserveOperators`): a dropped
 *      "less than or equal" reverses what the professional recorded.
 *   2. Known signs get a plain spelling (arrow, tick, warning sign).
 *   3. A letter with an accent outside the font prints as its base letter.
 *   4. Anything else prints PDF_UNKNOWN_CHARACTER. Nothing visible is dropped.
 *
 * Every non-ASCII character in this file is written as an escape, so the file
 * itself stays plain.
 */
import { preserveOperators } from "@/lib/reports/mould-lab-results";

/** Printed in place of a character the font cannot draw and no rule spells. */
export const PDF_UNKNOWN_CHARACTER = "[?]";

/** The Windows-1252 characters that sit outside Latin-1. */
const CP1252_EXTRAS = new Set(
  Array.from(
    "\u20AC\u201A\u0192\u201E\u2026\u2020\u2021\u02C6\u2030\u0160\u2039\u0152\u017D" +
      "\u2018\u2019\u201C\u201D\u2022\u2013\u2014\u02DC\u2122\u0161\u203A\u0153\u017E\u0178",
  ),
);

/** True when a standard PDF font can draw this single character. */
export function isPdfDrawable(ch: string): boolean {
  const cp = ch.codePointAt(0);
  if (cp === undefined) return false;
  if (cp >= 0x20 && cp <= 0x7e) return true;
  if (cp >= 0xa1 && cp <= 0xff) return true;
  return CP1252_EXTRAS.has(ch);
}

/** Marks that change how the previous character looks and carry no meaning alone. */
const INVISIBLE = /[\uFE0E\uFE0F\u200B-\u200D\u2060\uFEFF\u00AD]/g;

/** Signs with a plain spelling that keeps their meaning. */
const SPELLED: Array<[RegExp, string]> = [
  [/[\u2713\u2714\u2611\u2705]/gu, "[X]"],
  [/[\u2717\u2718\u2610\u274C]/gu, "[ ]"],
  [/[\u2192\u2794\u279C\u21D2\u27A1]/gu, "->"],
  [/[\u2190\u21D0\u2B05]/gu, "<-"],
  [/[\u2194\u21D4]/gu, "<->"],
  [/\u26A0/gu, "[!]"],
  [/[\u2212\u2010\u2011\u2012]/gu, "-"],
  [/\u2015/gu, "\u2014"],
  [/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/gu, " "],
  [/\u2032/gu, "'"],
  [/\u2033/gu, '"'],
  [/\u2082/gu, "2"],
  [/\u2083/gu, "3"],
];

/** Letters that do not split into base letter plus accent. */
const SPECIAL_LETTERS: Record<string, string> = {
  "\u0111": "d",
  "\u0110": "D",
  "\u0142": "l",
  "\u0141": "L",
  "\u0131": "i",
  "\u0130": "I",
};

const COMBINING_MARKS = /[\u0300-\u036F]/g;

function cleanCharacter(ch: string): string {
  if (ch === "\n") return ch;
  if (isPdfDrawable(ch)) return ch;
  const special = SPECIAL_LETTERS[ch];
  if (special) return special;
  const cp = ch.codePointAt(0) ?? 0;
  if (cp < 0x20 || (cp >= 0x7f && cp <= 0xa0)) return " ";
  // A stray accent whose letter came through on its own: the letter is kept.
  if (cp >= 0x0300 && cp <= 0x036f) return "";
  const base = ch.normalize("NFD").replace(COMBINING_MARKS, "");
  if (base && base !== ch && Array.from(base).every(isPdfDrawable)) return base;
  return PDF_UNKNOWN_CHARACTER;
}

/**
 * Clean text for a standard PDF font. Line breaks are kept (as "\n"); every
 * other character of the result can be drawn.
 */
export function pdfSafeText(value: unknown): string {
  if (value === null || value === undefined) return "";
  let text = preserveOperators(String(value))
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, "    ")
    .replace(INVISIBLE, "");
  for (const [pattern, spelling] of SPELLED) {
    text = text.replace(pattern, spelling);
  }
  // Compose first, so "e" + accent is judged as the one letter it is.
  let out = "";
  for (const ch of text.normalize("NFC")) out += cleanCharacter(ch);
  return out;
}

/**
 * A file-name part that is safe inside a Content-Disposition header: plain
 * letters, digits, dot, underscore and hyphen. A header cannot carry a
 * character outside Latin-1, and a quote or slash would break the name.
 */
export function safeFileNamePart(value: unknown): string {
  const plain = pdfSafeLine(value)
    .normalize("NFD")
    .replace(COMBINING_MARKS, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
  return plain || "report";
}

/** The same cleaner for a single-line value (address, report number, name). */
export function pdfSafeLine(value: unknown): string {
  return pdfSafeText(value).replace(/\s*\n+\s*/g, " ").trim();
}
