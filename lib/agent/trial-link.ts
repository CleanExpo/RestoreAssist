import { SITE_ORIGIN } from "@/lib/seo/structured-data";

/** The stable public entry. /trial is an alias of the same redirect. */
export const TRIAL_ENTRY_PATH = "/start";
export const TRIAL_ALIAS_PATH = "/trial";
export const SIGNUP_PATH = "/signup";

/**
 * Query keys a campaign may pass through to the sign-up form. Anything else
 * is dropped, including tokens and open-redirect targets.
 */
export const TRIAL_QUERY_KEYS = [
  "ref",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_term",
] as const;

const ALLOWED = new Set<string>(TRIAL_QUERY_KEYS);
const MAX_VALUE_LENGTH = 200;

function cleanValue(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, MAX_VALUE_LENGTH);
}

/**
 * Path on this origin that the trial links redirect to. The sign-up form
 * grants the free trial; this function only chooses the URL.
 */
export function trialSignupPath(
  params: URLSearchParams | Record<string, string | undefined>,
): string {
  const source =
    params instanceof URLSearchParams
      ? params
      : new URLSearchParams(
          Object.entries(params).flatMap(([key, value]) =>
            value ? [[key, value]] : [],
          ),
        );

  const next = new URLSearchParams();
  for (const key of TRIAL_QUERY_KEYS) {
    if (!ALLOWED.has(key)) continue;
    const raw = source.get(key);
    if (raw == null) continue;
    const value = cleanValue(raw);
    if (!value) continue;
    next.set(key, value);
  }

  const query = next.toString();
  return query ? `${SIGNUP_PATH}?${query}` : SIGNUP_PATH;
}

export function absoluteTrialUrl(
  params?: URLSearchParams | Record<string, string | undefined>,
): string {
  if (!params) return `${SITE_ORIGIN}${TRIAL_ENTRY_PATH}`;
  const path = trialSignupPath(params);
  const query = path.includes("?") ? path.slice(path.indexOf("?")) : "";
  return `${SITE_ORIGIN}${TRIAL_ENTRY_PATH}${query}`;
}
