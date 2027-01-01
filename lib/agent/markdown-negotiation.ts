import { parseAccept, qualityFor } from "@/lib/agent/accept-header";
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
  "meet",
  "offline",
  "og",
  "onboarding",
  "pilot",
  "portal",
  "pricing",
  "privacy",
  "pulse",
  "report-check",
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
  "trial-feedback",
]);

/**
 * Public campaign URLs rewritten to static HTML in next.config.mjs.
 * They are not app directories, so they are not part of KNOWN_APP_ROOTS.
 */
export const REWRITE_ROOTS = new Set([
  "30-in-30",
  "cost-calculator",
  "features-gallery",
  "teardown",
]);

/**
 * Roots outside PASSTHROUGH_PREFIXES that have routes below them in app/. A
 * path below any other root is missing, whether the root is a page or a
 * campaign rewrite. The negotiation test checks this set against app/.
 */
const ROOTS_WITH_CHILD_ROUTES = new Set([
  ".well-known",
  "blog",
  "contractors",
  "dev",
  "help",
  "job-file-audit",
  "landing",
  "onboarding",
  "pilot",
  "pulse",
  "resources",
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
  "/meet",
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

/**
 * True only when the client explicitly names text/markdown and does not
 * prefer text/html. A browser Accept of text/html plus a wildcard is not
 * a markdown request.
 */
export function prefersMarkdown(accept: string | null): boolean {
  if (!accept) return false;
  const items = parseAccept(accept);
  if (!items.some((item) => item.type === "text/markdown")) return false;
  const markdown = qualityFor(items, "text/markdown");
  return markdown > 0 && markdown >= qualityFor(items, "text/html");
}

function firstSegment(pathname: string): string {
  return normalisePublicPath(pathname).split("/").filter(Boolean)[0] ?? "";
}

/** True for a path that is never answered with markdown, whatever the client accepts. */
export function isPassthrough(pathname: string): boolean {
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
  const known = KNOWN_APP_ROOTS.has(root) || REWRITE_ROOTS.has(root);
  if (known && (path === `/${root}` || ROOTS_WITH_CHILD_ROUTES.has(root))) return null;

  return {
    status: 404,
    body: input.method === "HEAD" ? "" : markdownNotFound(path),
    headers: MARKDOWN_RESPONSE_HEADERS,
  };
}
