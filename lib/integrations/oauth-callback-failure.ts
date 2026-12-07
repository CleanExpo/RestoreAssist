/**
 * RA-8968: the one owner of what the OAuth callback tells a user when the
 * connection fails. The callback used to turn every exception into "Token
 * exchange failed", which hid a Xero account with two authorised
 * organisations. Only fixed wording is returned: never the raw error text,
 * so a token or secret in an exception cannot reach the address bar.
 */
export type OAuthCallbackFailureKind =
  | "multiple_organisations"
  | "no_organisation"
  | "organisation_removed"
  | "provider_rejected"
  | "connection_changed"
  | "network"
  | "unknown";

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

export function classifyOAuthCallbackFailure(err: unknown): OAuthCallbackFailure {
  const text = err instanceof Error ? err.message : "";
  const code = (err as { code?: unknown } | null)?.code;

  if (/Multiple Xero organisations are authorised/i.test(text)) {
    return {
      kind: "multiple_organisations",
      message:
        "More than one Xero organisation was authorised. Connect again and tick exactly one organisation.",
    };
  }
  if (/No Xero organisation is authorised/i.test(text)) {
    return {
      kind: "no_organisation",
      message: "No Xero organisation was authorised. Connect again and tick one organisation.",
    };
  }
  if (/no longer authorised/i.test(text)) {
    return {
      kind: "organisation_removed",
      message:
        "The Xero organisation connected before is no longer authorised. Connect again and tick that organisation.",
    };
  }
  const rejected = /token exchange failed \((\d{3})\)/i.exec(text);
  if (rejected) {
    return {
      kind: "provider_rejected",
      message: `Xero refused the sign-in (status ${rejected[1]}). Check the app's client secret and redirect address, then connect again.`,
    };
  }
  if (/binding changed/i.test(text)) {
    return {
      kind: "connection_changed",
      message: "The connection changed while you were signing in. Connect again.",
    };
  }
  if (typeof code === "string" && NETWORK_CODES.has(code)) {
    return {
      kind: "network",
      message: "RestoreAssist could not reach the provider. Wait a minute and connect again.",
    };
  }
  return {
    kind: "unknown",
    message: "The connection failed for a reason we could not identify. Support can read the log.",
  };
}
