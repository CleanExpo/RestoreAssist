/**
 * TEST-ONLY helpers for forging NextAuth session cookies in the E2E
 * test-helper routes under app/api/test/. Mirrors the JWT shape produced
 * by lib/auth.ts callbacks so middleware + getServerSession accept it.
 *
 * Never imported outside app/api/test/.
 */
import { encode } from "next-auth/jwt";
import { sessionCookieName, sessionCookieSecure } from "@/lib/auth/session-cookie";
import {
  isProductionRuntime,
  servesProductionHost,
} from "@/lib/deployment-environment";

// Vercel preview/sandbox deploys run with NODE_ENV=production, which makes
// NextAuth expect the `__Secure-` cookie name and the `Secure` flag. The test
// helpers are gated by ALLOW_TEST_HELPERS (not NODE_ENV), so they DO run on
// sandbox; they take the name and flag from the one owner (RA-8755), otherwise
// getServerSession can't see the session and the page renders the logged-out
// shell.
export const SESSION_COOKIE_NAME = sessionCookieName();

interface ForgeArgs {
  userId: string;
  email: string;
  role: "USER" | "ADMIN" | "MANAGER";
  setupCompletedAt?: Date | null;
}

const MAX_AGE_SECONDS = 90 * 24 * 60 * 60; // matches authOptions.session.maxAge

/**
 * Mint a NextAuth-compatible JWT for the given user. The payload mirrors
 * the shape lib/auth.ts assembles in its jwt() callback so downstream
 * middleware + session() callback treat it as a valid login.
 */
export async function forgeSessionJwt(args: ForgeArgs): Promise<string> {
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) throw new Error("NEXTAUTH_SECRET is not configured");

  const nowSeconds = Math.floor(Date.now() / 1000);

  const token = await encode({
    secret,
    maxAge: MAX_AGE_SECONDS,
    token: {
      sub: args.userId,
      email: args.email,
      role: args.role,
      // Custom claims mirrored from lib/auth.ts callbacks
      mintedAt: nowSeconds,
      rememberMe: true,
      customExp: nowSeconds + MAX_AGE_SECONDS,
      needsOnboarding: false,
      revocationChecked: true,
      setupCompletedAt:
        args.setupCompletedAt instanceof Date
          ? args.setupCompletedAt.toISOString()
          : null,
    },
  });

  return token;
}

export function sessionCookieAttributes(maxAgeSeconds: number = MAX_AGE_SECONDS): string {
  const base = `Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
  // NextAuth requires the Secure flag in production; the `__Secure-` cookie
  // prefix is also browser-enforced HTTPS-only.
  return sessionCookieSecure() ? `${base}; Secure` : base;
}

/**
 * Single source of truth for the test-helper route guard (RA-6680 / RA-6940,
 * D-03 2026-12-21). Returns `true` when the helpers MUST be blocked (the route
 * returns 404).
 *
 * The helpers run only when ALL of these hold:
 *
 *  1. `ALLOW_TEST_HELPERS === "true"` — the opt-in the sandbox project and the
 *     CI E2E jobs set and the real production app never does.
 *  2. The deployment does not serve the real production hosts
 *     (servesProductionHost: NEXTAUTH_URL or ALLOWED_APP_HOSTS names
 *     restoreassist.app). No flag lifts this.
 *  3. On ANY production build or runtime (isProductionRuntime: NODE_ENV or
 *     VERCEL_ENV is "production"), the deployment ALSO opts in with
 *     `ALLOW_TEST_HELPERS_IN_PROD_ENV === "true"`.
 *
 * D-03: this used to treat production as `VERCEL_ENV === "production"` only.
 * Production moved to DigitalOcean, which never sets VERCEL_ENV, so on the real
 * app ALLOW_TEST_HELPERS alone would have opened session forging. Condition 3
 * now keys on NODE_ENV too, restoring the two-misconfiguration invariant, and
 * condition 2 makes the real production host unforgeable whatever the flags.
 * CI's `next start` E2E job and the sandbox set both flags deliberately.
 */
export function testHelpersBlocked(): boolean {
  if (process.env.ALLOW_TEST_HELPERS !== "true") return true;
  if (servesProductionHost()) return true;
  const prodEnvOptIn = process.env.ALLOW_TEST_HELPERS_IN_PROD_ENV === "true";
  return isProductionRuntime() && !prodEnvOptIn;
}
