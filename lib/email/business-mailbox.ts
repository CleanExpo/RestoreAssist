/**
 * Sending through a business's own Google Workspace / Gmail or Microsoft 365
 * mailbox (founder, 17/12/2026).
 *
 * Scopes are send-only: Gmail `gmail.send` and Microsoft `Mail.Send`. Neither
 * can read the inbox. Nothing here logs a token, an address or a message body.
 *
 * This file only talks to Google and Microsoft. Which mailbox to use, token
 * storage and the platform fallback live in `lib/email/business-sender.ts`.
 */

import crypto from "crypto";
import { getMicrosoftTenantId } from "@/lib/cloud-mirror/onedrive";
import { readEnv } from "@/lib/env";

export type MailboxProvider = "GOOGLE" | "MICROSOFT";

export const GOOGLE_SEND_SCOPES = [
  "https://www.googleapis.com/auth/gmail.send",
  "openid",
  "email",
] as const;

export const MICROSOFT_SEND_SCOPES = [
  "offline_access",
  "openid",
  "email",
  "User.Read",
  "Mail.Send",
] as const;

export const MAILBOX_SEND_TIMEOUT_MS = 15_000;

/**
 * Why a mailbox send did not go through.
 *  - "auth": the connection is revoked, expired or lacks the send scope. The
 *    message was NOT sent, so a fallback send is safe.
 *  - "rejected": the provider refused this message (4xx). NOT sent.
 *  - "ambiguous": timeout or 5xx. The provider may have sent it, so the caller
 *    must not send it again another way.
 */
export type MailboxFailureKind = "auth" | "rejected" | "ambiguous";

export class MailboxSendError extends Error {
  constructor(
    readonly kind: MailboxFailureKind,
    message: string,
  ) {
    super(message);
    this.name = "MailboxSendError";
  }
}

export function businessEmailRedirectUri(provider: MailboxProvider): string {
  const base = (readEnv("NEXTAUTH_URL") ?? "http://localhost:3000").replace(
    /\/$/,
    "",
  );
  return `${base}/api/oauth/business-email/${provider.toLowerCase()}/callback`;
}

export function googleClientCredentials(): {
  clientId: string;
  clientSecret: string;
} | null {
  const clientId = readEnv("GOOGLE_CLIENT_ID")?.trim();
  const clientSecret = readEnv("GOOGLE_CLIENT_SECRET")?.trim();
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

export function microsoftClientCredentials(): {
  clientId: string;
  clientSecret: string;
} | null {
  const clientId = readEnv("MICROSOFT_CLIENT_ID")?.trim();
  const clientSecret = readEnv("MICROSOFT_CLIENT_SECRET")?.trim();
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

export function buildGoogleSendAuthUrl(opts: {
  state: string;
  codeChallenge: string;
  redirectUri: string;
  clientId: string;
}): string {
  const params = new URLSearchParams({
    client_id: opts.clientId,
    redirect_uri: opts.redirectUri,
    response_type: "code",
    scope: GOOGLE_SEND_SCOPES.join(" "),
    state: opts.state,
    code_challenge: opts.codeChallenge,
    code_challenge_method: "S256",
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "false",
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

export function buildMicrosoftSendAuthUrl(opts: {
  state: string;
  codeChallenge: string;
  redirectUri: string;
  clientId: string;
}): string {
  const params = new URLSearchParams({
    client_id: opts.clientId,
    response_type: "code",
    redirect_uri: opts.redirectUri,
    response_mode: "query",
    scope: MICROSOFT_SEND_SCOPES.join(" "),
    state: opts.state,
    code_challenge: opts.codeChallenge,
    code_challenge_method: "S256",
  });
  return `https://login.microsoftonline.com/${getMicrosoftTenantId()}/oauth2/v2.0/authorize?${params.toString()}`;
}

export interface MailboxTokens {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: Date | null;
}

function tokenEndpoint(provider: MailboxProvider): string {
  return provider === "GOOGLE"
    ? "https://oauth2.googleapis.com/token"
    : `https://login.microsoftonline.com/${getMicrosoftTenantId()}/oauth2/v2.0/token`;
}

function credentialsFor(provider: MailboxProvider) {
  return provider === "GOOGLE"
    ? googleClientCredentials()
    : microsoftClientCredentials();
}

async function postTokenRequest(
  provider: MailboxProvider,
  body: URLSearchParams,
): Promise<MailboxTokens> {
  const res = await fetch(tokenEndpoint(provider), {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(MAILBOX_SEND_TIMEOUT_MS),
  });
  const json = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error?: string;
  };
  if (!res.ok || !json.access_token) {
    // invalid_grant = revoked or expired refresh token: the business must
    // reconnect. The provider's error text is not echoed (it can carry ids).
    const kind: MailboxFailureKind =
      res.status === 400 || res.status === 401 ? "auth" : "ambiguous";
    throw new MailboxSendError(
      kind,
      json.error === "invalid_grant"
        ? "The mailbox connection was revoked or has expired."
        : `The ${provider === "GOOGLE" ? "Google" : "Microsoft"} sign-in could not be refreshed (${res.status}).`,
    );
  }
  return {
    accessToken: json.access_token,
    refreshToken: json.refresh_token ?? null,
    expiresAt: json.expires_in
      ? new Date(Date.now() + json.expires_in * 1000)
      : null,
  };
}

export async function exchangeMailboxCode(input: {
  provider: MailboxProvider;
  code: string;
  codeVerifier: string;
  redirectUri: string;
}): Promise<MailboxTokens> {
  const creds = credentialsFor(input.provider);
  if (!creds) throw new MailboxSendError("auth", "Mailbox sign-in is not configured.");
  const body = new URLSearchParams({
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    code: input.code,
    code_verifier: input.codeVerifier,
    redirect_uri: input.redirectUri,
    grant_type: "authorization_code",
  });
  if (input.provider === "MICROSOFT") {
    body.set("scope", MICROSOFT_SEND_SCOPES.join(" "));
  }
  return postTokenRequest(input.provider, body);
}

export async function refreshMailboxToken(
  provider: MailboxProvider,
  refreshToken: string,
): Promise<MailboxTokens> {
  const creds = credentialsFor(provider);
  if (!creds) throw new MailboxSendError("auth", "Mailbox sign-in is not configured.");
  const body = new URLSearchParams({
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  });
  if (provider === "MICROSOFT") {
    body.set("scope", MICROSOFT_SEND_SCOPES.join(" "));
  }
  return postTokenRequest(provider, body);
}

/** The signed-in mailbox address, read once at connect time. */
export async function fetchMailboxAddress(
  provider: MailboxProvider,
  accessToken: string,
): Promise<string | null> {
  const url =
    provider === "GOOGLE"
      ? "https://openidconnect.googleapis.com/v1/userinfo"
      : "https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName";
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(MAILBOX_SEND_TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const data = (await res.json().catch(() => ({}))) as {
    email?: string;
    mail?: string | null;
    userPrincipalName?: string | null;
  };
  return data.email ?? data.mail ?? data.userPrincipalName ?? null;
}

export interface MailboxMessage {
  from: { email: string; name?: string };
  to: string[];
  replyTo?: string;
  subject: string;
  html: string;
  text?: string;
  attachments?: { filename: string; content: string; contentType?: string }[];
}

const UNSAFE_HEADER = /[\r\n]/;

function assertHeaderSafe(value: string): string {
  if (UNSAFE_HEADER.test(value)) {
    throw new MailboxSendError("rejected", "An email header contained a line break.");
  }
  return value;
}

/** RFC 2047 encoded-word, so names and subjects keep non-ASCII characters. */
function encodeWord(value: string): string {
  assertHeaderSafe(value);
  return /^[\x20-\x7e]*$/.test(value)
    ? value
    : `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

function formatAddress(addr: { email: string; name?: string }): string {
  assertHeaderSafe(addr.email);
  if (!addr.name) return `<${addr.email}>`;
  const name = addr.name.replace(/["\\]/g, "");
  return `${encodeWord(`"${name}"`)} <${addr.email}>`;
}

function wrapBase64(content: string): string {
  return content.replace(/.{1,76}/g, "$&\r\n").trimEnd();
}

/** A plain RFC 5322 message for the Gmail API `raw` field. */
export function buildMimeMessage(msg: MailboxMessage): string {
  const boundary = `ra_${crypto.randomBytes(12).toString("hex")}`;
  const alt = `alt_${crypto.randomBytes(12).toString("hex")}`;
  const headers = [
    `From: ${formatAddress(msg.from)}`,
    `To: ${msg.to.map((email) => formatAddress({ email })).join(", ")}`,
    ...(msg.replyTo ? [`Reply-To: ${formatAddress({ email: msg.replyTo })}`] : []),
    `Subject: ${encodeWord(msg.subject)}`,
    "MIME-Version: 1.0",
  ];
  const alternative = [
    `Content-Type: multipart/alternative; boundary="${alt}"`,
    "",
    `--${alt}`,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64(Buffer.from(msg.text ?? "", "utf8").toString("base64")),
    `--${alt}`,
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64(Buffer.from(msg.html, "utf8").toString("base64")),
    `--${alt}--`,
  ];
  if (!msg.attachments?.length) {
    return [...headers, ...alternative, ""].join("\r\n");
  }
  const parts = [
    ...headers,
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    ...alternative,
  ];
  for (const a of msg.attachments) {
    const filename = assertHeaderSafe(a.filename).replace(/"/g, "");
    parts.push(
      `--${boundary}`,
      `Content-Type: ${assertHeaderSafe(a.contentType || "application/octet-stream")}; name="${filename}"`,
      "Content-Transfer-Encoding: base64",
      `Content-Disposition: attachment; filename="${filename}"`,
      "",
      wrapBase64(a.content),
    );
  }
  parts.push(`--${boundary}--`, "");
  return parts.join("\r\n");
}

function classifyHttpFailure(status: number): MailboxFailureKind {
  if (status === 401 || status === 403) return "auth";
  if (status === 408 || status === 429 || status >= 500) return "ambiguous";
  return "rejected";
}

async function guardedFetch(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(MAILBOX_SEND_TIMEOUT_MS),
    });
  } catch {
    // A timeout or dropped connection: the provider may have sent it.
    throw new MailboxSendError("ambiguous", "The mailbox did not answer in time.");
  }
}

/** Send through Gmail. Returns Gmail's message id. */
export async function sendViaGmail(
  accessToken: string,
  msg: MailboxMessage,
): Promise<string> {
  const raw = Buffer.from(buildMimeMessage(msg), "utf8").toString("base64url");
  const res = await guardedFetch(
    "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ raw }),
    },
  );
  if (!res.ok) {
    throw new MailboxSendError(
      classifyHttpFailure(res.status),
      `Gmail did not accept the message (${res.status}).`,
    );
  }
  const data = (await res.json().catch(() => ({}))) as { id?: string };
  if (!data.id) {
    throw new MailboxSendError("ambiguous", "Gmail returned no message id.");
  }
  return `gmail:${data.id}`;
}

/**
 * Send through Microsoft Graph. Graph's sendMail answers 202 with no message
 * id, so a local receipt id is minted and sent as an x- header for tracing.
 */
export async function sendViaMicrosoftGraph(
  accessToken: string,
  msg: MailboxMessage,
): Promise<string> {
  const receipt = crypto.randomUUID();
  for (const v of [msg.subject, msg.from.email, ...(msg.replyTo ? [msg.replyTo] : [])]) {
    assertHeaderSafe(v);
  }
  const res = await guardedFetch("https://graph.microsoft.com/v1.0/me/sendMail", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      message: {
        subject: msg.subject,
        body: { contentType: "HTML", content: msg.html },
        toRecipients: msg.to.map((address) => ({ emailAddress: { address } })),
        ...(msg.replyTo
          ? { replyTo: [{ emailAddress: { address: msg.replyTo } }] }
          : {}),
        internetMessageHeaders: [{ name: "x-restoreassist-receipt", value: receipt }],
        ...(msg.attachments?.length
          ? {
              attachments: msg.attachments.map((a) => ({
                "@odata.type": "#microsoft.graph.fileAttachment",
                name: a.filename,
                contentType: a.contentType || "application/octet-stream",
                contentBytes: a.content,
              })),
            }
          : {}),
      },
      saveToSentItems: true,
    }),
  });
  if (res.status !== 202 && !res.ok) {
    throw new MailboxSendError(
      classifyHttpFailure(res.status),
      `Microsoft 365 did not accept the message (${res.status}).`,
    );
  }
  return `graph:${receipt}`;
}
