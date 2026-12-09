/**
 * RestoreAssist document kit — text-unchanged helper (RA-9029, AC-1 and AC-7
 * of the document design spec; summary on the Linear ticket).
 *
 * Test-only. When a renderer is converted to the kit, its slice proves the
 * words drawn did not change: the multiset of whitespace-delimited tokens
 * from the old and new renderer must match (AC-1), and the drawn sequence must
 * follow a section order written down for the fixture, not taken from the
 * renderer's own output (AC-7).
 *
 * What may be ignored is narrow on purpose, so it cannot hide a deleted word:
 * - page furniture is removed only as a whole multi-token run (e.g. the four
 *   tokens of "Page 2 of 5"), never as a single word that could be body text;
 * - the kit's new labels are removed only from the candidate render, and only
 *   up to the number of times each is declared, so a base word of the same
 *   spelling is still compared.
 * Every compare refuses empty evidence instead of reporting a match.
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

/**
 * A page-furniture run: a sequence of token patterns, each matched against one
 * whole token, e.g. `[/Page/, /\d+/, /of/, /\d+/]`. Use at least two patterns;
 * a one-pattern run could remove a body word.
 */
export type FurnitureRun = readonly RegExp[];

function wholeMatch(re: RegExp, token: string): boolean {
  const m = new RegExp(re.source, re.flags.replace(/[gy]/g, "")).exec(token);
  return m !== null && m.index === 0 && m[0].length === token.length;
}

/** Remove every contiguous run of tokens that matches one of the furniture runs. */
export function stripFurniture(tokens: readonly string[], runs: readonly FurnitureRun[]): string[] {
  for (const run of runs) {
    if (run.length < 2) throw new Error("a furniture run needs at least two token patterns");
  }
  const out: string[] = [];
  let i = 0;
  outer: while (i < tokens.length) {
    for (const run of runs) {
      if (i + run.length <= tokens.length && run.every((re, k) => wholeMatch(re, tokens[i + k]))) {
        i += run.length;
        continue outer;
      }
    }
    out.push(tokens[i]);
    i++;
  }
  return out;
}

/**
 * Remove the kit's new labels from a candidate render: each declared label
 * once per declaration, first occurrences first. Apply to the candidate only.
 */
export function stripNewLabels(candidate: readonly string[], labels: readonly string[]): string[] {
  const remaining = new Map<string, number>();
  for (const l of labels) remaining.set(l, (remaining.get(l) ?? 0) + 1);
  return candidate.filter((t) => {
    const left = remaining.get(t) ?? 0;
    if (left === 0) return true;
    remaining.set(t, left - 1);
    return false;
  });
}

export interface MultisetDiff {
  equal: boolean;
  /** Tokens the base drew that the candidate did not, with how many are missing. */
  missing: Record<string, number>;
  /** Tokens the candidate drew that the base did not, with how many are extra. */
  extra: Record<string, number>;
}

/**
 * AC-1: compare two token lists as multisets. Throws when either list is
 * empty: an empty extraction proves nothing and must not read as a match.
 */
export function compareTokenMultisets(base: readonly string[], candidate: readonly string[]): MultisetDiff {
  if (base.length === 0 || candidate.length === 0) {
    throw new Error("compareTokenMultisets: an empty token list is not evidence; the extraction drew nothing");
  }
  const counts = new Map<string, number>();
  for (const t of base) counts.set(t, (counts.get(t) ?? 0) + 1);
  for (const t of candidate) counts.set(t, (counts.get(t) ?? 0) - 1);
  const missing: Array<[string, number]> = [];
  const extra: Array<[string, number]> = [];
  for (const [t, n] of counts) {
    if (n > 0) missing.push([t, n]);
    if (n < 0) extra.push([t, -n]);
  }
  return {
    equal: missing.length === 0 && extra.length === 0,
    // fromEntries defines own properties, so a "__proto__" token is kept.
    missing: Object.fromEntries(missing),
    extra: Object.fromEntries(extra),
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
 * Throws when the written order is empty: there is nothing to prove.
 */
export function sequenceMismatch(
  drawn: readonly string[],
  expectedSections: readonly string[],
): SequenceMismatch | null {
  const expected = expectedSections.flatMap(splitTokens);
  if (expected.length === 0) {
    throw new Error("sequenceMismatch: the written section order is empty");
  }
  const len = Math.max(expected.length, drawn.length);
  for (let i = 0; i < len; i++) {
    if (expected[i] !== drawn[i]) return { index: i, expected: expected[i], drawn: drawn[i] };
  }
  return null;
}
