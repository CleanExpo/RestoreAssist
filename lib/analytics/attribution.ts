/** Optional first-touch attribution. Collect only after a marketing opt-in.
 * Signup must independently verify the preference on the incoming request.
 */
export const FIRST_TOUCH_COOKIE = "ra_ft";

const MAX_LEN = 120;
// Leave headroom below the browser limit for the cookie name and attributes.
const MAX_TOUCH_VALUE_LENGTH = 3800;

export type FirstTouch = {
  source?: string;
  medium?: string;
  campaign?: string;
  content?: string;
  term?: string;
  /** Campaign ref captured at /start. Not an account identifier. */
  ref?: string;
  referrer?: string;
  landing?: string;
  at?: string;
};

const CAMPAIGN_KEYS = ["source", "medium", "campaign", "content", "term"] as const;
const GOOGLE_CLICK_KEYS = ["gclid", "gbraid", "wbraid"] as const;
const CLICK_ID_KEYS = [...GOOGLE_CLICK_KEYS, "fbclid"] as const;
const UNSUPPORTED_LABEL_CHAR = /(?![\u200C\u200D])[\p{C}\p{Zl}\p{Zp}]/u;

const KEYS: (keyof FirstTouch)[] = [
  ...CAMPAIGN_KEYS,
  "ref",
  "referrer",
  "landing",
  "at",
];

function campaignLabel(value: string) {
  const printable = value.replace(new RegExp(UNSUPPORTED_LABEL_CHAR, "gu"), "");
  return Array.from(printable.trim()).slice(0, MAX_LEN).join("").trimEnd() || undefined;
}

const PREFERENCE = "ra_marketing";
const ALLOW = "allow-v1";
const DECLINE = "decline-v1";
const MARKER = "v1.";
const LIFETIME = 90 * 24 * 60 * 60;
export type MarketingChoice = "allow" | "decline" | "unset";

type CookieJar = Pick<Document, "cookie" | "referrer">;
type Page = Pick<Location, "protocol" | "pathname" | "hostname" | "search">;

function cookieValue(doc: Pick<CookieJar, "cookie">, key: string) {
  const values = doc.cookie.split(/;\s*/).filter((c) => c.startsWith(key + "="));
  if (values.length > 1) throw new Error("Ambiguous preference");
  return values.length === 1 ? values[0].slice(key.length + 1) : undefined;
}

function write(doc: CookieJar, page: Page, name: string, value: string) {
  const secure = page.protocol === "https:" ? "; Secure" : "";
  doc.cookie = name + "=" + value + "; Max-Age=" + (value ? LIFETIME : 0) +
    "; Path=/; SameSite=Lax" + secure;
}

function clearTouch(doc: CookieJar, page: Page) {
  // Expire our root cookie even if another path also has one. The caller
  // checks for leftovers and warns if we cannot confirm removal.
  if (doc.cookie.split(/;\s*/).some((pair) => pair.startsWith(FIRST_TOUCH_COOKIE + "="))) {
    write(doc, page, FIRST_TOUCH_COOKIE, "");
  }
}

export function marketingIsOff(doc: CookieJar): boolean {
  try {
    const preference = cookieValue(doc, PREFERENCE);
    return (preference === undefined || preference === DECLINE) &&
      cookieValue(doc, FIRST_TOUCH_COOKIE) === undefined;
  } catch {
    return false;
  }
}

export function setMarketing(doc: CookieJar, page: Page, next: "allow" | "decline"): MarketingChoice {
  if (next !== "allow" && next !== "decline") return "unset";
  if (next === "decline") {
    // A browser may reject an overwrite but still accept cookie expiry.
    try {
      write(doc, page, PREFERENCE, DECLINE);
    } catch {
      // A rejected write can still leave a readable, removable permission.
    }
    try {
      // Never erase a saved refusal when a second scope also reports allow.
      // Expire only a single confirmed permission left by a failed write.
      if (cookieValue(doc, PREFERENCE) === ALLOW) write(doc, page, PREFERENCE, "");
    } catch {
      // Preserve ambiguous preferences and attempt touch removal independently.
    }
    try {
      clearTouch(doc, page);
      return cookieValue(doc, FIRST_TOUCH_COOKIE) === undefined &&
        cookieValue(doc, PREFERENCE) === DECLINE ? "decline" : "unset";
    } catch {
      return "unset";
    }
  }
  try {
    // Keep the existing pair on the same retention clock.
    if (signupAttribution({ get: () => doc.cookie })) return "allow";
    // Never revive an old, pre-consent campaign on a new opt-in.
    if (cookieValue(doc, PREFERENCE) !== ALLOW) {
      clearTouch(doc, page);
      if (cookieValue(doc, FIRST_TOUCH_COOKIE) !== undefined) return "unset";
    }
    write(doc, page, PREFERENCE, ALLOW);
    if (cookieValue(doc, PREFERENCE) !== ALLOW) return "unset";
    return syncMarketing(doc, page, true);
  } catch {
    return "unset";
  }
}

// Only a deliberate opt-in may write a touch. A page visit must never
// recreate it, even if withdrawal could remove only the touch cookie.
export function syncMarketing(doc: CookieJar, page: Page, capture = false): MarketingChoice {
  try {
    const preference = cookieValue(doc, PREFERENCE);
    if (preference !== ALLOW) {
      clearTouch(doc, page);
      return preference === DECLINE ? "decline" : "unset";
    }
    if (!capture) return "allow";
    const previous = cookieValue(doc, FIRST_TOUCH_COOKIE);
    if (previous?.startsWith(MARKER) && parseFirstTouch(previous.slice(MARKER.length))) return "allow";
    if (previous) {
      clearTouch(doc, page);
      if (cookieValue(doc, FIRST_TOUCH_COOKIE) !== undefined) return "unset";
    }
    const q = new URLSearchParams(page.search);
    const touch: FirstTouch = { at: new Date().toISOString() };
    const clickIds = CLICK_ID_KEYS.flatMap((key) => q.getAll(key)).filter(Boolean);
    for (const key of CAMPAIGN_KEYS) {
      const value = q.get("utm_" + key);
      // Check decoded values before truncation, including IDs in repeated query parameters.
      if (value && !UNSUPPORTED_LABEL_CHAR.test(value) && !clickIds.some((id) => value.includes(id))) {
        const label = campaignLabel(value);
        if (label) touch[key] = label;
      }
    }
    const ref = q.get("ref");
    if (ref && !UNSUPPORTED_LABEL_CHAR.test(ref) && !clickIds.some((id) => ref.includes(id))) {
      const label = campaignLabel(ref);
      if (label) touch.ref = label;
    }
    if (!touch.source && GOOGLE_CLICK_KEYS.some((key) => q.getAll(key).some(Boolean))) touch.source = "google-ads";
    if (!touch.source && q.getAll("fbclid").some(Boolean)) touch.source = "meta";
    if (doc.referrer) {
      const host = new URL(doc.referrer).hostname;
      if (host && host !== page.hostname) touch.referrer = host.slice(0, MAX_LEN);
    }
    // Exclude variable identifiers and private paths even if the shell is reused.
    if (["/", "/signup", "/pricing", "/report-check", "/features"].includes(page.pathname)) {
      touch.landing = page.pathname;
    }
    if (cookieValue(doc, PREFERENCE) === ALLOW) {
      let value = MARKER + encodeURIComponent(JSON.stringify(touch));
      // Keep the source and core campaign fields before lower-priority labels.
      for (const key of ["ref", ...[...CAMPAIGN_KEYS].reverse()] as const) {
        if (value.length <= MAX_TOUCH_VALUE_LENGTH) break;
        delete touch[key];
        value = MARKER + encodeURIComponent(JSON.stringify(touch));
      }
      write(doc, page, FIRST_TOUCH_COOKIE, value);
      if (cookieValue(doc, FIRST_TOUCH_COOKIE) !== value) return "unset";
    }
    return cookieValue(doc, PREFERENCE) === ALLOW ? "allow" : "unset";
  } catch {
    return "unset";
  }
}

// A normalised cookie jar may silently discard a conflicting choice.
// Read the original header and require exactly one preference and touch.
export function signupAttribution(headers: Pick<Headers, "get">): FirstTouch | null {
  try {
    const cookie = headers.get("cookie");
    if (!cookie || cookieValue({ cookie }, PREFERENCE) !== ALLOW) return null;
    const value = cookieValue({ cookie }, FIRST_TOUCH_COOKIE);
    if (!value?.startsWith(MARKER)) return null;
    return parseFirstTouch(value.slice(MARKER.length));
  } catch {
    return null;
  }
}

/**
 * Parse and sanitise the raw cookie value. Returns null for a missing,
 * malformed or empty cookie. Only known keys survive, each clamped to a
 * short printable string, because the cookie is attacker-controlled input.
 */
export function parseFirstTouch(raw: string | undefined | null): FirstTouch | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.startsWith("{") ? raw : decodeURIComponent(raw));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const out: FirstTouch = {};
  for (const key of KEYS) {
    const value = (parsed as Record<string, unknown>)[key];
    if (typeof value !== "string") continue;
    const clean = CAMPAIGN_KEYS.some((campaignKey) => campaignKey === key)
      ? campaignLabel(value)
      : value.replace(/[^\x20-\x7E]/g, "").trim().slice(0, MAX_LEN);
    if (clean) out[key] = clean;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function cleanTouchValue(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const clean = value.replace(/[^\x20-\x7E]/g, "").trim().slice(0, MAX_LEN);
  return clean || undefined;
}

/**
 * The public hostname this request came in on. Taken from the headers, not the
 * request URL: behind the production listener that URL carries the listener
 * address (0.0.0.0), so our own pages would look like an outside source.
 */
export function siteHostFromHeaders(headers: Pick<Headers, "get">): string {
  const host =
    headers.get("x-forwarded-host")?.split(",")[0]?.trim() ||
    headers.get("host")?.trim() ||
    "restoreassist.app";
  return host.split(":")[0] || host;
}

/** Hostname of an external referrer. Same-site and unparseable values are dropped. */
export function externalReferrerHost(
  referrer: string | null | undefined,
  siteHost: string,
): string | undefined {
  if (!referrer) return undefined;
  try {
    const host = new URL(referrer).hostname.toLowerCase();
    if (!host) return undefined;
    // www.restoreassist.app and other subdomains are the same site.
    const own = siteHost.toLowerCase().replace(/^www\./, "");
    const bare = host.replace(/^www\./, "");
    if (bare === own || bare.endsWith(`.${own}`)) return undefined;
    return host.slice(0, MAX_LEN);
  } catch {
    return undefined;
  }
}

/**
 * The tags on the address of one page request. Counted without a user id and
 * never stored on the device: only signupAttribution, which needs the visitor's
 * permission, may be linked to an account.
 */
export function firstTouchFromUrl(input: {
  searchParams: URLSearchParams;
  referrer: string | null | undefined;
  siteHost: string;
  landing: string;
}): FirstTouch | null {
  const out: FirstTouch = {};
  const source = cleanTouchValue(input.searchParams.get("utm_source"));
  const medium = cleanTouchValue(input.searchParams.get("utm_medium"));
  const campaign = cleanTouchValue(input.searchParams.get("utm_campaign"));
  const content = cleanTouchValue(input.searchParams.get("utm_content"));
  const term = cleanTouchValue(input.searchParams.get("utm_term"));
  const ref = cleanTouchValue(input.searchParams.get("ref"));
  if (source) out.source = source;
  if (medium) out.medium = medium;
  if (campaign) out.campaign = campaign;
  if (content) out.content = content;
  if (term) out.term = term;
  if (ref) out.ref = ref;
  if (!out.source && input.searchParams.get("gclid")) out.source = "google-ads";
  if (!out.source && input.searchParams.get("fbclid")) out.source = "meta";
  const referrer = externalReferrerHost(input.referrer, input.siteHost);
  if (referrer) out.referrer = referrer;
  const landing = cleanTouchValue(input.landing);
  if (landing) out.landing = landing;
  out.at = new Date().toISOString();
  return Object.keys(out).length > 1 ? out : null;
}
