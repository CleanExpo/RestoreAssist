/** Single-line contractor display name — blocks prompt injection via brandName. */
export function sanitizeConciergeBrandName(raw?: string): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw
    .replace(/[\r\n\t\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  if (!cleaned) return undefined;
  if (/[<>{}]/.test(cleaned)) return undefined;
  return cleaned;
}