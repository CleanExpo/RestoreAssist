/**
 * RA-8667 item 2, "Preview as customer": the part proxy.ts needs, with no
 * database or session imports, so it runs in the proxy.
 *
 * The preview is one cookie that holds the id of the account that switched it
 * on. The cookie gives no right to anything:
 *   - the preview verdicts also need a platform support operator, proved from
 *     the allowlist and the database (addon-preview.ts);
 *   - here it only takes rights away. While it is on, the account that holds
 *     it cannot start or change anything in billing.
 *
 * billingWriteRefusedInPreview is the one list of what is refused. Every route
 * that can start a checkout, create a Stripe customer or write an entitlement
 * must be on it: lib/__tests__/addon-preview-proxy.test.ts finds those routes
 * by reading the code and fails on one that is missing.
 */

export const ADDON_PREVIEW_COOKIE = "ra_addon_preview";

/** The preview switches itself off after two hours. */
export const ADDON_PREVIEW_MAX_AGE_SECONDS = 2 * 60 * 60;

export const ADDON_PREVIEW_REFUSAL =
  "Customer preview is on, so billing and team changes are off. Turn the preview off first.";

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

const REFUSED_WRITES: readonly RegExp[] = [
  // Checkouts, the billing portal and the plan.
  /^\/api\/addons\/(checkout|verify|check-pending)$/,
  /^\/api\/create-checkout-session$/,
  /^\/api\/checkout-lifetime$/,
  /^\/api\/cancel-subscription$/,
  /^\/api\/reactivate-subscription$/,
  /^\/api\/verify-subscription$/,
  /^\/api\/check-active-subscription$/,
  /^\/api\/subscription\/portal$/,
  /^\/api\/invoices\/[^/]+\/checkout$/,
  /^\/api\/revenue\/job-file-audit\/checkout$/,
  /^\/api\/account\/delete$/,
  // Entitlements: the Founding Trial grant, and adding a technician, which
  // can record the free trial seat.
  /^\/api\/admin\/founding-trial$/,
  /^\/api\/team\/invites$/,
  /^\/api\/team\/members\/[^/]+$/,
  /^\/api\/invites\/[^/]+$/,
];

/** Refused whatever the method: these change Stripe or billing on a GET too. */
const REFUSED_ANY_METHOD: readonly RegExp[] = [/^\/api\/billing\/connect\//];

const READ_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

export function billingWriteRefusedInPreview(
  method: string,
  url: { pathname: string; searchParams: URLSearchParams },
): boolean {
  let path = url.pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    // Keep the path as sent.
  }
  path = path.replace(/\/+$/, "");
  if (REFUSED_ANY_METHOD.some((p) => p.test(`${path}/`))) return true;
  if (READ_METHODS.has(method.toUpperCase())) {
    // A refresh copies the Stripe add-on subscriptions into entitlements.
    return path === "/api/subscription" && url.searchParams.has("refresh");
  }
  return REFUSED_WRITES.some((p) => p.test(path));
}
