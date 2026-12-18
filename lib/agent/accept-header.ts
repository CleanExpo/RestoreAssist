/**
 * The one reader of an Accept header for the public agent surface (markdown
 * pages and the MCP endpoint), so both read quality values the same way.
 */

export interface AcceptItem {
  type: string;
  q: number;
}

export function parseAccept(header: string): AcceptItem[] {
  return header
    .split(",")
    .map((part) => {
      const [typePart, ...params] = part
        .split(";")
        .map((piece) => piece.trim())
        .filter(Boolean);
      let q = 1;
      for (const param of params) {
        const [key, raw] = param.split("=").map((piece) => piece.trim());
        if (key.toLowerCase() === "q") {
          const value = Number(raw);
          if (!Number.isNaN(value)) q = value;
        }
      }
      return { type: (typePart ?? "").toLowerCase(), q };
    })
    .filter((item) => item.type.length > 0);
}

/** Quality of the most specific range that matches type, including wildcards. 0 is a refusal. */
export function qualityFor(items: AcceptItem[], type: string): number {
  const major = type.slice(0, type.indexOf("/"));
  let best = 0;
  let specificity = 0;
  for (const item of items) {
    const spec =
      item.type === type ? 3 : item.type === `${major}/*` ? 2 : item.type === "*/*" ? 1 : 0;
    if (spec > specificity) {
      specificity = spec;
      best = item.q;
    } else if (spec === specificity && spec > 0) {
      best = Math.max(best, item.q);
    }
  }
  return specificity === 0 ? 0 : best;
}
