/**
 * RA-8667 item 2, "Preview as customer": the part proxy.ts needs, with no
 * database or session imports, so it runs in the proxy.
 *
 * The preview is one cookie that holds the id of the account that switched it
 * on. The cookie gives no right to anything:
 *   - the preview verdicts also need a platform support operator, proved from
 *     the allowlist and the database (addon-preview.ts);
 *   - here it only takes rights away. While it is on, the account that holds
 *     it cannot change anything.
 *
 * refusedInPreview is the one rule. A request that changes something is refused
 * unless it is on the short allowed list, so a new route is refused without
 * anyone adding it here. A read (GET) goes through unless it is one of the
 * reads that also write billing: lib/__tests__/addon-preview-proxy.test.ts
 * finds those by reading the code and fails on one that is not refused.
 */

export const ADDON_PREVIEW_COOKIE = "ra_addon_preview";

/** The preview switches itself off after two hours. */
export const ADDON_PREVIEW_MAX_AGE_SECONDS = 2 * 60 * 60;

export const ADDON_PREVIEW_REFUSAL =
  "Customer preview is on, so nothing can be bought or changed. Turn the preview off first.";

type HeadersLike = { get(name: string): string | null };

/** The account ids the request's preview cookie names (empty when there is none). */
function cookieAccountIds(headers: HeadersLike): string[] {
  const ids: string[] = [];
  for (const part of (headers.get("cookie") ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at < 0 || part.slice(0, at).trim() !== ADDON_PREVIEW_COOKIE) continue;
    try {
      const id = decodeURIComponent(part.slice(at + 1).trim());
      if (id) ids.push(id);
    } catch {
      // Not a value this app wrote.
    }
  }
  return ids;
}

export function hasAddonPreviewCookie(headers: HeadersLike): boolean {
  return cookieAccountIds(headers).length > 0;
}

/** True when the preview cookie belongs to this account. */
export function addonPreviewCookieIsFor(
  headers: HeadersLike,
  userId: string,
): boolean {
  return cookieAccountIds(headers).includes(userId);
}

/**
 * The only changes let through. The path is matched exactly as it was sent, so
 * an unusual spelling of it (encoded, or a trailing slash) is refused.
 */
const ALLOWED_CHANGES: readonly { method: string; path: RegExp; reason: string }[] = [
  {
    method: "PUT",
    path: /^\/api\/addons\/catalog$/,
    reason: "The preview switch itself, so it can be turned off.",
  },
  {
    method: "POST",
    path: /^\/api\/auth\/(?:signin|signout|callback)(?:\/[a-z-]+)?$/,
    reason: "Signing in and out.",
  },
  {
    method: "POST",
    path: /^\/api\/auth\/(?:session|_log)$/,
    reason: "Refreshing the session, and the sign-in library's own error log.",
  },
  {
    method: "POST",
    path: /^\/api\/properties\/scrape$/,
    reason:
      "The floor plan fetch. In the preview it answers what a customer without the pack gets, before it fetches anything.",
  },
];

/** Reads that also change billing: a Stripe account link, or a plan copied from Stripe. */
const REFUSED_READS: readonly RegExp[] = [
  /^\/api\/billing\/connect\//,
  /^\/api\/subscription$/,
];

const READ_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

export function refusedInPreview(method: string, pathname: string): boolean {
  const verb = method.toUpperCase();
  if (!READ_METHODS.has(verb)) {
    return !ALLOWED_CHANGES.some((a) => a.method === verb && a.path.test(pathname));
  }
  let path = pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    // Keep the path as sent.
  }
  path = path.replace(/\/+$/, "");
  return REFUSED_READS.some((p) => p.test(path) || p.test(`${path}/`));
}
