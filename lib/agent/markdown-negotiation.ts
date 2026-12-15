import {
  hasPublicMarkdown,
  markdownForPath,
  markdownNotFound,
  normalisePublicPath,
} from "@/lib/agent/public-markdown";

/**
 * First URL segments that belong to the app. A markdown request for any
 * other segment is a missing page and gets a markdown 404. Keeping the list
 * explicit means a probe such as /__ora-404-probe does not fall through to
 * the HTML error page.
 *
 * lib/agent/__tests__/markdown-negotiation.test.ts checks this set against
 * the directories in app/, so a new route is added here in the same change.
 */
export const KNOWN_APP_ROOTS = new Set([
  ".well-known",
  "about",
  "api",
  "auth",
  "billing",
  "blog",
  "capture",
  "compliance",
  "compliance-library",
  "contact",
  "contractors",
  "dashboard",
  "demo",
  "dev",
  "evidence-score",
  "faq",
  "features",
  "fonts",
  "forgot-password",
  "help",
  "how-it-works",
  "invite",
  "invoices",
  "job-file-audit",
  "landing",
  "login",
  "mcp",
  "offline",
  "og",
  "onboarding",
  "pilot",
  "portal",
  "pricing",
  "privacy",
  "pulse",
  "reports",
  "resources",
  "seat-required",
  "setup",
  "sign",
  "signup",
  "solutions",
  "start",
  "status",
  "subscribe",
  "support",
  "terms",
  "trial",
]);

/**
 * Public campaign URLs rewritten to static HTML in next.config.mjs.
 * They are not app directories, so they are not part of KNOWN_APP_ROOTS.
 */
const REWRITE_ROOTS = new Set([
  "30-in-30",
  "cost-calculator",
  "features-gallery",
  "teardown",
]);

/**
 * Paths whose response the app must own: authenticated surfaces, token
 * links, and APIs. Markdown negotiation never replaces them.
 */
const PASSTHROUGH_PREFIXES = [
  "/api",
  "/auth",
  "/billing",
  "/capture",
  "/compliance",
  "/dashboard",
  "/invite",
  "/invoices",
  "/portal",
  "/reports",
  "/setup",
  "/sign",
  "/_next",
];

export const MARKDOWN_RESPONSE_HEADERS: Record<string, string> = {
  "Content-Type": "text/markdown; charset=utf-8",
  Vary: "Accept",
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "public, max-age=300",
};

interface AcceptItem {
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
        if (key === "q") {
          const value = Number(raw);
          if (!Number.isNaN(value)) q = value;
        }
      }
      return { type: (typePart ?? "").toLowerCase(), q };
    })
    .filter((item) => item.type.length > 0);
}

/**
 * True only when the client explicitly names text/markdown and does not
 * prefer text/html. A browser Accept of text/html plus a wildcard is not
 * a markdown request.
 */
/** Quality of the most specific range that matches type, including wildcards. */
function qualityFor(items: AcceptItem[], type: string): number {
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

export function prefersMarkdown(accept: string | null): boolean {
  if (!accept) return false;
  const items = parseAccept(accept);
  const markdown = items.find((item) => item.type === "text/markdown");
  if (!markdown || markdown.q <= 0) return false;
  return markdown.q >= qualityFor(items, "text/html");
}

function firstSegment(pathname: string): string {
  return normalisePublicPath(pathname).split("/").filter(Boolean)[0] ?? "";
}

function isPassthrough(pathname: string): boolean {
  const path = normalisePublicPath(pathname);
  return PASSTHROUGH_PREFIXES.some(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`),
  );
}

export interface MarkdownNegotiation {
  status: number;
  body: string;
  headers: Record<string, string>;
}

export function negotiatePublicMarkdown(input: {
  method: string;
  accept: string | null;
  pathname: string;
}): MarkdownNegotiation | null {
  if (input.method !== "GET" && input.method !== "HEAD") return null;
  if (!prefersMarkdown(input.accept)) return null;
  if (isPassthrough(input.pathname)) return null;

  const path = normalisePublicPath(input.pathname);
  const document = hasPublicMarkdown(path) ? markdownForPath(path) : null;
  if (document) {
    return {
      status: 200,
      body: input.method === "HEAD" ? "" : document,
      headers: MARKDOWN_RESPONSE_HEADERS,
    };
  }

  const root = firstSegment(path);
  if (root && (KNOWN_APP_ROOTS.has(root) || REWRITE_ROOTS.has(root))) return null;

  return {
    status: 404,
    body: input.method === "HEAD" ? "" : markdownNotFound(path),
    headers: MARKDOWN_RESPONSE_HEADERS,
  };
}
