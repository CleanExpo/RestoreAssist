import type { APIResponse, BrowserContext } from "@playwright/test";
import { LOCAL_ORIGIN } from "./local-origin";

/**
 * The two names NextAuth gives the session cookie: `__Secure-` in a production
 * build, plain in `next dev` (lib/auth/session-cookie.ts owns the choice for the
 * app). This file is the only E2E file that spells them; every spec imports
 * these. tests/unit/e2e-session-cookie-parser.test.ts pins the parser below.
 */
export const PRODUCTION_SESSION_COOKIE = "__Secure-next-auth.session-token";
export const DEVELOPMENT_SESSION_COOKIE = "next-auth.session-token";
export const SESSION_COOKIE_NAMES = [PRODUCTION_SESSION_COOKIE, DEVELOPMENT_SESSION_COOKIE] as const;

/**
 * The cookie for a spec that signs its own token and runs against a production
 * build (`next build` + `next start`). That server reads only the `__Secure-`
 * name, over http too. Scoped by domain and path because Chromium refuses a
 * Secure cookie added with an http url. A spec whose server is `next dev` uses
 * DEVELOPMENT_SESSION_COOKIE instead.
 */
export function productionSessionCookie(baseUrl: string, value: string) {
  return {
    name: PRODUCTION_SESSION_COOKIE,
    value,
    domain: new URL(baseUrl).hostname,
    path: "/",
    httpOnly: true,
    secure: true,
    sameSite: "Lax" as const,
  };
}

/** True only for an exact session cookie name, never a name that merely ends in one. */
export function isSessionCookieName(name: string): boolean {
  return (SESSION_COOKIE_NAMES as readonly string[]).includes(name);
}

/**
 * The one parser for a session cookie in a Set-Cookie header (RA-8755). Every
 * E2E spec that reads the session cookie calls this; do not write another regex.
 *
 * Playwright joins several Set-Cookie headers with newlines. Each line's cookie
 * pair is the text before its first `;`, and its name must equal a session
 * cookie name exactly, so `bogus-next-auth.session-token=x` is not a session.
 */
export function parseSessionCookie(
  setCookie: string | undefined,
): { name: string; value: string } | undefined {
  for (const line of (setCookie ?? "").split("\n")) {
    const pair = line.split(";", 1)[0].trim();
    const separatorIndex = pair.indexOf("=");
    if (separatorIndex <= 0) continue;
    const name = pair.slice(0, separatorIndex).trim();
    const value = pair.slice(separatorIndex + 1).trim();
    if (isSessionCookieName(name) && value) return { name, value };
  }
  return undefined;
}

export async function applySessionCookieFromResponse(
  context: BrowserContext,
  response: APIResponse,
) {
  const setCookie = response.headers()["set-cookie"];
  if (!setCookie) {
    throw new Error("Expected sign-in helper response to include Set-Cookie");
  }

  const session = parseSessionCookie(setCookie);
  if (!session) {
    throw new Error("Sign-in helper Set-Cookie carried no session cookie");
  }

  const url = new URL(process.env.PLAYWRIGHT_BASE_URL ?? LOCAL_ORIGIN);

  await context.addCookies([
    {
      name: session.name,
      value: session.value,
      // domain + path, not url: Chromium refuses a Secure cookie added with an
      // http url ("Invalid cookie fields"), but accepts it for localhost this way.
      domain: url.hostname,
      path: "/",
      httpOnly: true,
      // Copy the server's own Secure attribute. A production build names the
      // cookie `__Secure-...` and sets Secure even on http://localhost
      // (lib/auth/session-cookie.ts); the browser refuses that name without it.
      secure: url.protocol === "https:" || hasSecureAttribute(setCookie),
      sameSite: "Lax",
    },
  ]);
}

function hasSecureAttribute(setCookie: string): boolean {
  const line = setCookie
    .split("\n")
    .find((l) => isSessionCookieName(l.split(";", 1)[0].split("=", 1)[0].trim()));
  return (line ?? "")
    .split(";")
    .slice(1)
    .some((attribute) => attribute.trim().toLowerCase() === "secure");
}

/**
 * `name=value` for a request Cookie header, taken from a sign-in response's
 * Set-Cookie. The server picks the name (development or production build), so
 * the spec never has to guess it.
 */
export function sessionCookieHeaderFromSetCookie(setCookie: string | undefined): string | undefined {
  const session = parseSessionCookie(setCookie);
  return session ? `${session.name}=${session.value}` : undefined;
}
