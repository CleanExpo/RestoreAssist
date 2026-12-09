import { getServerSession } from "next-auth";
import { liveSessionToken } from "@/lib/auth/session-revocation";
import type { NextRequest } from "next/server";
import { authOptions } from "@/lib/auth";

type ApiSession = {
  user?: {
    id?: string;
    email?: string | null;
    name?: string | null;
    image?: string | null;
    role?: string;
  };
};

/**
 * Session for App Router API handlers.
 *
 * `getServerSession(authOptions)` is the primary path (CLAUDE.md / RULES).
 * In Next.js 16 route handlers the cookie store can come back without a
 * usable `user.id` even when the request still carries
 * the session cookie. Fall back to the request's JWT (getToken) so dashboard
 * GETs do not 401 a logged-in operator.
 */
export async function getApiSession(
  req?: NextRequest,
): Promise<ApiSession | null> {
  const session = (await getServerSession(authOptions)) as ApiSession | null;
  if (session?.user?.id) return session;
  if (!req) return session;

  // liveSessionToken applies the session() callback's limits (customExp, the
  // revoked flag) and the user's latest revoke to the cookie as sent. The
  // callback's revoke verdict never reaches a replayed copy of the original
  // cookie, so without the lookup this fallback would bring back a session
  // that was ended (RA-8858). A token with no customExp is refused too:
  // GET /api/user/profile relies on every accepted token expiring within
  // 90 days, before the cleanup cron purges the ACCOUNT_DELETED tombstone.
  // A failed lookup grants nothing: this path only adds identity.
  let token: Awaited<ReturnType<typeof liveSessionToken>>;
  try {
    token = await liveSessionToken(req);
  } catch {
    return session;
  }
  if (!token?.sub) return session;

  return {
    ...session,
    user: {
      ...(session?.user ?? {}),
      id: token.sub,
      email: token.email ?? session?.user?.email,
      name: typeof token.name === "string" ? token.name : session?.user?.name,
      role:
        typeof (token as { role?: string }).role === "string"
          ? (token as { role: string }).role
          : session?.user?.role,
    },
  };
}
