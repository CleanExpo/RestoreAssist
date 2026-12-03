export function isSafeDashboardPath(path: string): boolean {
  if (!path.startsWith("/dashboard")) return false;
  if (path.includes("..") || path.includes("//")) return false;
  if (/\/portal\b/i.test(path)) return false;
  return /^\/dashboard[\w\-/.?=&%]*$/i.test(path);
}

export function splitDashboardPathLinks(text: string): Array<
  | { type: "text"; value: string }
  | { type: "link"; href: string; label: string }
> {
  const re = /(\/dashboard(?:\/[a-z0-9-]+(?:\/[a-z0-9-]+)*)?)/gi;
  const out: Array<
    | { type: "text"; value: string }
    | { type: "link"; href: string; label: string }
  > = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = re.exec(text)) !== null) {
    const path = match[1]!;
    if (!isSafeDashboardPath(path)) continue;
    if (match.index > lastIndex) {
      out.push({ type: "text", value: text.slice(lastIndex, match.index) });
    }
    out.push({ type: "link", href: path, label: path });
    lastIndex = match.index + path.length;
  }

  if (out.length === 0) return [{ type: "text", value: text }];
  if (lastIndex < text.length) {
    out.push({ type: "text", value: text.slice(lastIndex) });
  }
  return out;
}