/**
 * RA-8858: a session that "Sign out everywhere" ended stays ended on every path
 * that reads the session cookie itself.
 *
 * These tests use a REAL encoded session cookie, the REAL next-auth/jwt getToken
 * and a real NextRequest. Only Prisma and getServerSession are stubbed:
 * getServerSession returns what NextAuth returns once the jwt callback has
 * stripped a revoked token (a session with no user).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encode } from "next-auth/jwt";
import { NextRequest } from "next/server";

const { findFirst, getServerSession } = vi.hoisted(() => ({
  findFirst: vi.fn(),
  getServerSession: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: { securityEvent: { findFirst } },
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("next-auth", () => ({ getServerSession }));

import { getApiSession } from "@/lib/auth/get-api-session";
import { liveSessionToken } from "@/lib/auth/session-revocation";
import { sessionCookieName } from "@/lib/auth/session-cookie";
import { GET as googleDriveToken } from "@/app/api/claims/google-drive-token/route";

const SECRET = "ra-8858-test-secret-not-real";
const NOW = Math.floor(Date.now() / 1000);
const MINTED_AT = NOW - 3600;

async function cookieFor(extra: Record<string, unknown> = {}): Promise<string> {
  const jwt = await encode({
    secret: SECRET,
    maxAge: 90 * 24 * 3600,
    token: {
      sub: "user-ra8858",
      email: "owner@example.test",
      role: "ADMIN",
      mintedAt: MINTED_AT,
      customExp: NOW + 7 * 24 * 3600,
      googleAccessToken: "google-access-token-placeholder",
      ...extra,
    },
  });
  return `${sessionCookieName()}=${jwt}`;
}

function requestWith(cookie: string): NextRequest {
  return new NextRequest("http://localhost:3000/api/anything", {
    headers: { cookie },
  });
}

function revokedAt(seconds: number) {
  findFirst.mockResolvedValue({ createdAt: new Date(seconds * 1000) });
}

beforeEach(() => {
  vi.stubEnv("NEXTAUTH_SECRET", SECRET);
  findFirst.mockReset();
  findFirst.mockResolvedValue(null);
  getServerSession.mockReset();
  // What getServerSession gives once the jwt callback stripped the user.
  getServerSession.mockResolvedValue({ expires: "2099-01-01T00:00:00.000Z" });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("getApiSession request fallback", () => {
  it("refuses the original cookie replayed after a newer revoke", async () => {
    revokedAt(MINTED_AT + 60);
    const session = await getApiSession(requestWith(await cookieFor()));
    expect(session?.user?.id).toBeUndefined();
  });

  it("control: accepts a cookie minted after the latest revoke", async () => {
    revokedAt(MINTED_AT - 60);
    const session = await getApiSession(requestWith(await cookieFor()));
    expect(session?.user?.id).toBe("user-ra8858");
  });

  it("control: accepts a cookie when the user was never revoked", async () => {
    const session = await getApiSession(requestWith(await cookieFor()));
    expect(session?.user?.id).toBe("user-ra8858");
  });

  it("refuses when the revoke lookup fails (fails closed)", async () => {
    findFirst.mockRejectedValue(new Error("database unavailable"));
    const session = await getApiSession(requestWith(await cookieFor()));
    expect(session?.user?.id).toBeUndefined();
  });

  it("looks up revokes for the cookie's own user", async () => {
    await getApiSession(requestWith(await cookieFor()));
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: "user-ra8858", eventType: "SESSIONS_REVOKED" },
      }),
    );
  });
});

describe("liveSessionToken", () => {
  it("refuses a revoked cookie", async () => {
    revokedAt(MINTED_AT + 1);
    await expect(liveSessionToken(requestWith(await cookieFor()))).resolves.toBeNull();
  });

  it("refuses a cookie minted in the same second as the revoke (fail closed)", async () => {
    revokedAt(MINTED_AT);
    await expect(liveSessionToken(requestWith(await cookieFor()))).resolves.toBeNull();
  });

  it("control: keeps a cookie minted one second after the revoke", async () => {
    revokedAt(MINTED_AT - 1);
    const token = await liveSessionToken(requestWith(await cookieFor()));
    expect(token?.sub).toBe("user-ra8858");
  });

  it.each([
    ["past customExp", { customExp: NOW - 1 }],
    ["no customExp", { customExp: undefined }],
    ["flagged revoked", { revoked: true }],
  ])("refuses a cookie that is %s", async (_label, extra) => {
    await expect(liveSessionToken(requestWith(await cookieFor(extra)))).resolves.toBeNull();
  });

  it("refuses a cookie half a second after its customExp second began", async () => {
    const cookie = await cookieFor({ customExp: NOW + 10 });
    vi.useFakeTimers();
    try {
      vi.setSystemTime((NOW + 10) * 1000 + 500);
      await expect(liveSessionToken(requestWith(cookie))).resolves.toBeNull();
      vi.setSystemTime((NOW + 9) * 1000 + 500);
      const live = await liveSessionToken(requestWith(cookie));
      expect(live?.sub).toBe("user-ra8858");
    } finally {
      vi.useRealTimers();
    }
  });

  it("throws when the revoke lookup fails, so callers choose their own answer", async () => {
    findFirst.mockRejectedValue(new Error("database unavailable"));
    await expect(liveSessionToken(requestWith(await cookieFor()))).rejects.toThrow();
  });
});

describe("GET /api/claims/google-drive-token", () => {
  it("refuses a revoked cookie", async () => {
    revokedAt(MINTED_AT + 60);
    const res = await googleDriveToken(requestWith(await cookieFor()));
    expect(res.status).toBe(401);
  });

  it("refuses a request with no session cookie", async () => {
    const res = await googleDriveToken(
      new NextRequest("http://localhost:3000/api/claims/google-drive-token"),
    );
    expect(res.status).toBe(401);
  });

  it("control: answers a live cookie", async () => {
    const res = await googleDriveToken(requestWith(await cookieFor()));
    expect(res.status).toBe(200);
  });
});
