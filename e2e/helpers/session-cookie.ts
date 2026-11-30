import type { APIResponse, BrowserContext } from "@playwright/test";
import { LOCAL_ORIGIN } from "./local-origin";

export async function applySessionCookieFromResponse(
  context: BrowserContext,
  response: APIResponse,
) {
  const setCookie = response.headers()["set-cookie"];
  if (!setCookie) {
    throw new Error("Expected sign-in helper response to include Set-Cookie");
  }

  const [cookiePair] = setCookie.split(";");
  const separatorIndex = cookiePair.indexOf("=");
  if (separatorIndex <= 0) {
    throw new Error("Malformed Set-Cookie header from sign-in helper");
  }

  const url = new URL(process.env.PLAYWRIGHT_BASE_URL ?? LOCAL_ORIGIN);

  await context.addCookies([
    {
      name: cookiePair.slice(0, separatorIndex),
      value: cookiePair.slice(separatorIndex + 1),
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
  return setCookie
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
  const match = (setCookie ?? "").match(/((?:__Secure-)?next-auth\.session-token)=([^;\s]+)/);
  return match ? `${match[1]}=${match[2]}` : undefined;
}
