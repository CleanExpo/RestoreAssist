/**
 * The one owner of "was this session ended by Sign out everywhere?" (RA-8858).
 *
 * app/api/auth/revoke-sessions writes a SESSIONS_REVOKED SecurityEvent. A
 * session token minted before the latest such event is over. Two kinds of
 * reader ask that question, and both must ask it here:
 *
 * - The jwt() callback in lib/auth.ts, on its periodic recheck. It calls
 *   latestSessionRevocation() and sessionRevokedSince(), and keeps its own
 *   fail-open policy for a database error.
 * - Anything that decodes the request's session cookie itself and treats its
 *   `sub` as the caller: getApiSession's fallback, the offline boundary and the
 *   Google Drive token route. The jwt() callback's verdict is written into the
 *   cookie NextAuth sends back, but a replayed copy of the original cookie
 *   never carries it, so these readers call liveSessionToken(), which applies
 *   the whole rule to the cookie as sent.
 *
 * proxy.ts runs where Prisma is not available and only gates pages; it does
 * not grant identity, so it does not call this.
 */
import type { NextRequest } from "next/server";
import { getToken, type JWT } from "next-auth/jwt";
import { prisma } from "@/lib/prisma";
import { readEnv } from "@/lib/env";
import { sessionCookieName } from "@/lib/auth/session-cookie";

/**
 * When the user's sessions were last revoked, in epoch seconds, or null when
 * they never were. A database error is thrown, never read as "not revoked".
 */
export async function latestSessionRevocation(
  userId: string,
): Promise<number | null> {
  const event = await prisma.securityEvent.findFirst({
    where: { userId, eventType: "SESSIONS_REVOKED" },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  return event ? Math.floor(event.createdAt.getTime() / 1000) : null;
}

/**
 * True when a token minted at `mintedAt` (epoch seconds) is ended by a revoke
 * at `revokedAt`. Both are whole seconds, so a token minted in the same second
 * as the revoke cannot be told apart from one minted just before it; it is
 * treated as revoked (fail closed, at worst one fresh sign-in is asked again).
 * The jwt() callback exempts the callback that has just run authorize(), so
 * the sign-in that set mintedAt is never cut off by this rule.
 */
export function sessionRevokedSince(
  revokedAt: number | null,
  mintedAt: number,
): boolean {
  return revokedAt !== null && revokedAt >= mintedAt;
}

/** The token's mint time in epoch seconds: mintedAt, else NextAuth's iat. */
export function tokenMintedAt(token: JWT): number | null {
  const mintedAt = (token as { mintedAt?: unknown }).mintedAt ?? token.iat;
  return typeof mintedAt === "number" && Number.isFinite(mintedAt)
    ? mintedAt
    : null;
}

/**
 * The request's session token, only while it is still a live session: it has
 * a `sub`, is not flagged revoked, is inside its customExp lifetime (the same
 * limit the session() callback enforces), has a known mint time, and was not
 * minted before the user's latest revoke.
 *
 * Returns null for every refusal. Throws when the revoke lookup fails, so each
 * caller decides how a database error answers (a 503, or no identity).
 */
export async function liveSessionToken(req: NextRequest): Promise<JWT | null> {
  const token = await getToken({
    req,
    secret: readEnv("NEXTAUTH_SECRET"),
    cookieName: sessionCookieName(),
  });
  if (!token?.sub || (token as { revoked?: unknown }).revoked) return null;

  // Exact time, not whole seconds: a token is over from the instant customExp
  // is reached (the offline boundary's rule before RA-8858).
  const customExp = (token as { customExp?: unknown }).customExp;
  if (
    typeof customExp !== "number" ||
    !Number.isFinite(customExp) ||
    Date.now() / 1000 >= customExp
  ) {
    return null;
  }

  const mintedAt = tokenMintedAt(token);
  if (mintedAt === null) return null;

  const revokedAt = await latestSessionRevocation(token.sub);
  if (sessionRevokedSince(revokedAt, mintedAt)) return null;

  return token;
}
