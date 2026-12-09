/**
 * RestoreAssist document kit — text-unchanged helper (RA-9029, spec AC-1, AC-7).
 *
 * Test-only. When a renderer is converted to the kit, its slice proves the
 * words drawn did not change: the multiset of whitespace-delimited tokens
 * from the old and new renderer must match (AC-1), and the drawn sequence must
 * follow a section order written down for the fixture, not taken from the
 * renderer's own output (AC-7).
 *
 * Page furniture (page numbers, running headers) and the kit's new labels are
 * removed first, by named lists, so they are visible in review.
 */

import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

/** Read every drawn text token from a PDF, in drawing order, page by page. */
export async function pdfTokens(bytes: Uint8Array): Promise<string[]> {
  const task = getDocument({ data: bytes.slice(), useSystemFonts: true });
  const doc = await task.promise;
  try {
    const tokens: string[] = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const content = await (await doc.getPage(n)).getTextContent();
      for (const item of content.items as Array<{ str?: string }>) {
        if (typeof item.str === "string") tokens.push(...splitTokens(item.str));
      }
    }
    return tokens;
  } finally {
    await task.destroy();
  }
}

/** Split text into whitespace-delimited tokens. */
export function splitTokens(text: string): string[] {
  return text.split(/\s+/).filter((t) => t.length > 0);
}

export interface FurnitureRules {
  /**
   * Token patterns that are page furniture, each anchored to a whole token,
   * e.g. a page counter. Named here so a reviewer sees exactly what is ignored.
   */
  furniture: readonly RegExp[];
  /** Exact tokens the kit adds (status word, rail captions, thread step names). */
  allowedNewLabels: readonly string[];
}

/** Remove furniture tokens and allow-listed new labels. */
export function stripFurniture(tokens: readonly string[], rules: FurnitureRules): string[] {
  const labels = new Set(rules.allowedNewLabels);
  return tokens.filter((t) => !labels.has(t) && !rules.furniture.some((re) => wholeMatch(re, t)));
}

function wholeMatch(re: RegExp, token: string): boolean {
  const m = new RegExp(re.source, re.flags.replace("g", "")).exec(token);
  return m !== null && m.index === 0 && m[0].length === token.length;
}

export interface MultisetDiff {
  equal: boolean;
  /** Tokens the base drew that the candidate did not, with how many are missing. */
  missing: Record<string, number>;
  /** Tokens the candidate drew that the base did not, with how many are extra. */
  extra: Record<string, number>;
}

/** AC-1: compare two token lists as multisets. */
export function compareTokenMultisets(base: readonly string[], candidate: readonly string[]): MultisetDiff {
  const counts = new Map<string, number>();
  for (const t of base) counts.set(t, (counts.get(t) ?? 0) + 1);
  for (const t of candidate) counts.set(t, (counts.get(t) ?? 0) - 1);
  const missing: Record<string, number> = {};
  const extra: Record<string, number> = {};
  for (const [t, n] of counts) {
    if (n > 0) missing[t] = n;
    if (n < 0) extra[t] = -n;
  }
  return {
    equal: Object.keys(missing).length === 0 && Object.keys(extra).length === 0,
    missing,
    extra,
  };
}

export interface SequenceMismatch {
  /** Index into the expected token list where the drawn tokens first differ. */
  index: number;
  expected: string | undefined;
  drawn: string | undefined;
}

/**
 * AC-7: the drawn tokens must equal the fixture's written section order,
 * token for token. Returns null when they match, else the first difference.
 */
export function sequenceMismatch(
  drawn: readonly string[],
  expectedSections: readonly string[],
): SequenceMismatch | null {
  const expected = expectedSections.flatMap(splitTokens);
  const len = Math.max(expected.length, drawn.length);
  for (let i = 0; i < len; i++) {
    if (expected[i] !== drawn[i]) return { index: i, expected: expected[i], drawn: drawn[i] };
  }
  return null;
}
