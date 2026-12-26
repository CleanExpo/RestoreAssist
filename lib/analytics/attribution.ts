/**
 * First-touch signup attribution.
 *
 * Marketing campaigns (Synthex, CCW distribution, email, paid) need to know
 * which source produced a trial. Before this, a signup recorded no source at
 * all, so no campaign could be credited with a trial or a paid conversion.
 *
 * FIRST_TOUCH_SCRIPT runs inline in the root layout. On the first page view
 * with no existing cookie it stores the UTM tags, the referring host and the
 * landing path in a first-party cookie for 90 days. The signup routes read it
 * with parseFirstTouch() and attach it to the `signup_completed` activation
 * event. No PII is stored: the referrer is reduced to its host.
 */

export const FIRST_TOUCH_COOKIE = "ra_ft";

const MAX_LEN = 120;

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

const KEYS: (keyof FirstTouch)[] = [
  "source",
  "medium",
  "campaign",
  "content",
  "term",
  "ref",
  "referrer",
  "landing",
  "at",
];

/**
 * Inline script. Kept dependency-free and wrapped in try/catch so a cookie
 * failure can never break page load. Same-site referrers are dropped so an
 * internal navigation is not mistaken for the acquisition source.
 */
export const FIRST_TOUCH_SCRIPT = `(function(){try{var n="${FIRST_TOUCH_COOKIE}";if(document.cookie.split("; ").some(function(c){return c.indexOf(n+"=")===0}))return;var q=new URLSearchParams(location.search),o={},k={source:"utm_source",medium:"utm_medium",campaign:"utm_campaign",content:"utm_content",term:"utm_term"};for(var f in k){var v=q.get(k[f]);if(v)o[f]=v.slice(0,${MAX_LEN})}var ref=q.get("ref");if(ref)o.ref=ref.slice(0,${MAX_LEN});if(!o.source&&q.get("gclid"))o.source="google-ads";if(!o.source&&q.get("fbclid"))o.source="meta";if(document.referrer){var h=new URL(document.referrer).hostname;if(h&&h!==location.hostname)o.referrer=h.slice(0,${MAX_LEN})}o.landing=location.pathname.slice(0,${MAX_LEN});o.at=new Date().toISOString();document.cookie=n+"="+encodeURIComponent(JSON.stringify(o))+"; Max-Age=7776000; Path=/; SameSite=Lax"+(location.protocol==="https:"?"; Secure":"")}catch(e){}})();`;

/**
 * Parse and sanitise the raw cookie value. Returns null for a missing,
 * malformed or empty cookie. Only known keys survive, each clamped to a
 * short printable string, because the cookie is attacker-controlled input.
 */
export function parseFirstTouch(raw: string | undefined | null): FirstTouch | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeURIComponent(raw));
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
    const clean = value.replace(/[^\x20-\x7E]/g, "").trim().slice(0, MAX_LEN);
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
 * First touch from the trial entry or the sign-up URL. Used when the cookie
 * is not set yet, so /start can store ref and UTM before the browser script runs.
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

/** Cookie wins. It is the first touch. The URL fills in only when it is absent. */
export function attributionForRequest(input: {
  cookie: string | undefined | null;
  searchParams: URLSearchParams;
  referrer: string | null | undefined;
  siteHost: string;
  landing: string;
}): FirstTouch | null {
  return (
    parseFirstTouch(input.cookie) ??
    firstTouchFromUrl({
      searchParams: input.searchParams,
      referrer: input.referrer,
      siteHost: input.siteHost,
      landing: input.landing,
    })
  );
}
