/**
 * RestoreAssist document kit: token-width guard (RA-9032).
 *
 * Test-only. A word wider than its column is drawn smaller or broken, which
 * the text-unchanged check in phase 1b must not meet on a fixture. This walks
 * a fixture and returns the path of every string holding a word wider than
 * `maxWidth` at `size`. It returns paths only, never the value.
 */

import type { PDFFont } from "pdf-lib";
import { pdfSafe } from "../primitives/base";

export function findTokensWiderThan(
  value: unknown,
  font: PDFFont,
  size: number,
  maxWidth: number,
  path = "$",
): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, i) => findTokensWiderThan(item, font, size, maxWidth, `${path}[${i}]`));
  }
  if (value !== null && typeof value === "object") {
    return Object.entries(value).flatMap(([k, v]) => findTokensWiderThan(v, font, size, maxWidth, `${path}.${k}`));
  }
  if (typeof value !== "string") return [];
  const tooWide = pdfSafe(value)
    .split(/ +/)
    .some((word) => word.length > 0 && font.widthOfTextAtSize(word, size) > maxWidth);
  return tooWide ? [path] : [];
}
