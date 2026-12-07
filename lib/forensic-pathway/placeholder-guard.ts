/**
 * No placeholder may reach a client document. One owner of the test: the
 * report, scope and SWMS builders all call findPlaceholder().
 */
const PATTERNS: readonly RegExp[] = [
  /\bTBC\b/i,
  /\bTBD\b/i,
  /to be confirmed/i,
  /\[[^\]]*(insert|enter|name|date|todo)[^\]]*\]/i,
  /lorem ipsum/i,
  /\bXXX+\b/,
  /\bN\/A\b/i,
  /\bTODO\b/,
  /\bG[A]P\b/,
  /\{\{[^}]*\}\}/,
];

/** The first placeholder found in the text, or null. */
export function findPlaceholder(text: string): string | null {
  for (const p of PATTERNS) {
    const m = p.exec(text);
    if (m) return m[0];
  }
  return null;
}

export function assertNoPlaceholder(label: string, text: string): void {
  const hit = findPlaceholder(text);
  if (hit) throw new Error(`Placeholder text "${hit}" in ${label}; leave the fact out or say it is scheduled`);
}
