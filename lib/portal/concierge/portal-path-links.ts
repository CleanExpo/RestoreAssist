export function isSafePortalPath(path: string): boolean {
  if (!path.startsWith("/portal")) return false;
  if (path.includes("..") || path.includes("//")) return false;
  if (/\/dashboard\b/i.test(path)) return false;
  return /^\/portal[\w\-/.?=&%]*$/i.test(path);
}

/** Split text into plain segments and /portal paths safe to linkify. */
export function splitPortalPathLinks(text: string): Array<
  | { type: "text"; value: string }
  | { type: "link"; href: string; label: string }
> {
  const re = /(\/portal(?:\/[a-z0-9-]+(?:\/[a-z0-9-]+)*)?)/gi;
  const out: Array<
    | { type: "text"; value: string }
    | { type: "link"; href: string; label: string }
  > = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = re.exec(text)) !== null) {
    const path = match[1]!;
    if (!isSafePortalPath(path)) continue;
    if (match.index > lastIndex) {
      out.push({ type: "text", value: text.slice(lastIndex, match.index) });
    }
    out.push({ type: "link", href: path, label: path });
    lastIndex = match.index + path.length;
  }

  if (out.length === 0) {
    return [{ type: "text", value: text }];
  }
  if (lastIndex < text.length) {
    out.push({ type: "text", value: text.slice(lastIndex) });
  }
  return out;
}