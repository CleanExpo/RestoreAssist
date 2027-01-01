/**
 * The one reader of an Accept header for the public agent surface (markdown
 * pages and the MCP endpoint), so both read quality values the same way.
 */

export interface AcceptItem {
  type: string;
  q: number;
}

/** Splits on a separator, leaving one inside a quoted value alone (RFC 9110 5.6.4). */
function splitOutsideQuotes(text: string, separator: "," | ";"): string[] {
  const pieces: string[] = [];
  let piece = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted && char === "\\") {
      piece += char + (text[++i] ?? "");
      continue;
    }
    if (char === '"') quoted = !quoted;
    if (char === separator && !quoted) {
      pieces.push(piece.trim());
      piece = "";
    } else {
      piece += char;
    }
  }
  pieces.push(piece.trim());
  return pieces.filter(Boolean);
}

/**
 * The ranges this site can answer. A range with a media parameter other than
 * charset=utf-8 asks for a variant the site does not have, so it is left out.
 * A weight that is not a number from 0 to 1 counts as 0: it states no usable
 * preference.
 */
export function parseAccept(header: string): AcceptItem[] {
  const items: AcceptItem[] = [];
  for (const range of splitOutsideQuotes(header, ",")) {
    const [type, ...params] = splitOutsideQuotes(range, ";");
    let q = 1;
    let servable = Boolean(type);
    for (const param of params) {
      const at = param.indexOf("=");
      const key = (at < 0 ? param : param.slice(0, at)).trim().toLowerCase();
      const value = at < 0 ? "" : param.slice(at + 1).trim();
      if (key === "q") {
        const weight = Number(value);
        q = weight >= 0 && weight <= 1 ? weight : 0;
      } else if (key !== "charset" || value.replaceAll('"', "").toLowerCase() !== "utf-8") {
        servable = false;
      }
    }
    if (servable) items.push({ type: type.toLowerCase(), q });
  }
  return items;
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
