/**
 * RA-8968: the one owner of what the OAuth callback tells a user.
 *
 * The callback's redirect address carries codes only, picked from the lists
 * below; the integrations page turns a code back into wording from the same
 * lists. Nothing from the request, the provider or an exception is copied into
 * the address or onto the screen. No imports: the page uses this in the browser.
 */
export const OAUTH_ERROR_MESSAGES = {
  invalid_provider: "That integration is not recognised. Start again from this page.",
  missing_code_or_state: "The sign-in did not return everything needed. Connect again.",
  invalid_state: "The sign-in expired or was already used. Connect again.",
  state_provider_mismatch: "The sign-in came back for a different integration. Connect again.",
  integration_not_found: "The integration to connect was not found. Connect again.",
  connection_not_ready: "Connection needs valid credentials and an authorised organisation.",
  provider_denied: "Access was not granted. Connect again and approve the request.",
  provider_unavailable:
    "The provider could not complete the sign-in. Wait a minute and connect again.",
  provider_error: "The provider reported an error. Connect again, or ask support to read the log.",
  multiple_organisations:
    "More than one Xero organisation was authorised. Connect again and tick exactly one organisation.",
  multiple_company_files:
    "MYOB did not say which company file to use, and this sign-in opens more than one. Connect again with a MYOB user who has access to only that file.",
  no_organisation: "No Xero organisation was authorised. Connect again and tick one organisation.",
  organisation_removed:
    "The Xero organisation connected before is no longer authorised. Connect again and tick that organisation. To use another one, disconnect Xero here first.",
  provider_rejected:
    "The provider refused the sign-in. Check the app's client secret and redirect address, then connect again.",
  connection_changed: "The connection changed while you were signing in. Connect again.",
  network: "RestoreAssist could not reach the provider. Wait a minute and connect again.",
  unknown: "The connection failed for a reason we could not identify. Support can read the log.",
} as const;

export type OAuthErrorCode = keyof typeof OAUTH_ERROR_MESSAGES;

/** Matches PROVIDER_CONFIG; a test fails if the two drift apart. */
export const OAUTH_PROVIDER_NAMES = {
  xero: "Xero",
  quickbooks: "QuickBooks",
  myob: "MYOB",
  servicem8: "ServiceM8",
  ascora: "Ascora",
  zoho: "Zoho CRM",
} as const;

const OAUTH_SUCCESS_SUFFIXES = {
  connected: "connected successfully",
  connected_dev: "connected (dev mode)",
} as const;

export type OAuthSuccessCode = keyof typeof OAUTH_SUCCESS_SUFFIXES;

function isKeyOf<T extends object>(list: T, value: string): value is string & keyof T {
  return Object.prototype.hasOwnProperty.call(list, value);
}

/** Maps the provider's `error` query value. `error_description` is never used. */
export function providerErrorCode(error: string): OAuthErrorCode {
  if (error === "access_denied") return "provider_denied";
  if (error === "server_error" || error === "temporarily_unavailable") {
    return "provider_unavailable";
  }
  return "provider_error";
}

/** The whole query string of a redirect back to the integrations page. */
export function oauthRedirectQuery(
  outcome: { error: OAuthErrorCode } | { success: OAuthSuccessCode },
  providerSegment: string,
): string {
  const query = new URLSearchParams(outcome);
  const slug = providerSegment.toLowerCase();
  if (isKeyOf(OAUTH_PROVIDER_NAMES, slug)) query.set("provider", slug);
  return query.toString();
}

export function oauthErrorToast(code: string | null): string | null {
  return code !== null && isKeyOf(OAUTH_ERROR_MESSAGES, code) ? OAUTH_ERROR_MESSAGES[code] : null;
}

export function oauthSuccessToast(code: string | null, provider: string | null): string | null {
  if (code === null || provider === null) return null;
  if (!isKeyOf(OAUTH_SUCCESS_SUFFIXES, code) || !isKeyOf(OAUTH_PROVIDER_NAMES, provider)) {
    return null;
  }
  return `${OAUTH_PROVIDER_NAMES[provider]} ${OAUTH_SUCCESS_SUFFIXES[code]}`;
}

export type OAuthCallbackFailureKind = Extract<
  OAuthErrorCode,
  | "connection_not_ready"
  | "multiple_organisations"
  | "multiple_company_files"
  | "no_organisation"
  | "organisation_removed"
  | "provider_rejected"
  | "connection_changed"
  | "network"
  | "unknown"
>;

export interface OAuthCallbackFailure {
  kind: OAuthCallbackFailureKind;
  message: string;
}

const NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "ECONNRESET",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
]);

function failureKind(err: unknown): OAuthCallbackFailureKind {
  const text = err instanceof Error ? err.message : "";
  const code = (err as { code?: unknown } | null)?.code;

  if (/Multiple Xero organisations are authorised/i.test(text)) return "multiple_organisations";
  if (/Multiple MYOB company files/i.test(text)) return "multiple_company_files";
  if (/No Xero organisation is authorised/i.test(text)) return "no_organisation";
  if (/no longer authorised/i.test(text)) return "organisation_removed";
  if (/token exchange failed \(\d{3}\)/i.test(text)) return "provider_rejected";
  if (/company file list|company was not named/i.test(text)) return "connection_not_ready";
  if (/(binding|connection) changed/i.test(text)) return "connection_changed";
  if (typeof code === "string" && NETWORK_CODES.has(code)) return "network";
  return "unknown";
}

export function classifyOAuthCallbackFailure(err: unknown): OAuthCallbackFailure {
  const kind = failureKind(err);
  return { kind, message: OAUTH_ERROR_MESSAGES[kind] };
}
