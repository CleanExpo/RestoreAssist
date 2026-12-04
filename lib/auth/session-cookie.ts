/**
 * The one owner of the NextAuth session cookie's name and Secure flag (RA-8755).
 *
 * Everything that writes the session cookie (lib/auth.ts authOptions, the iOS
 * handoff and redeem routes, the native token exchange, the E2E test helpers)
 * and everything that reads it (proxy.ts, getApiSession, the offline boundary)
 * imports these functions. Never re-derive the name or the flag elsewhere.
 *
 * Why this exists: NextAuth's getToken() picks its cookie name from whether
 * NEXTAUTH_URL is https, while lib/auth.ts named the cookie from NODE_ENV. In
 * production both are true, so the names agree. In a production build served
 * over plain http (CI, a local `next start`) the app wrote the `__Secure-` name
 * and proxy.ts read the plain name, so every signed-in page redirected to
 * /login. Readers now pass `cookieName: sessionCookieName()` to getToken().
 *
 * The rule itself is unchanged: a production build uses the `__Secure-` name
 * with the Secure flag, whatever NEXTAUTH_URL says. Existing production
 * sessions therefore keep working.
 */

import { isProductionBuild } from "@/lib/env";

export const PRODUCTION_SESSION_COOKIE_NAME = "__Secure-next-auth.session-token";
export const DEVELOPMENT_SESSION_COOKIE_NAME = "next-auth.session-token";

/** True in a production build: the cookie carries the Secure flag. */
export function sessionCookieSecure(): boolean {
  return isProductionBuild();
}

/** The session cookie name every writer sets and every reader reads. */
export function sessionCookieName(): string {
  return sessionCookieSecure()
    ? PRODUCTION_SESSION_COOKIE_NAME
    : DEVELOPMENT_SESSION_COOKIE_NAME;
}
