/**
 * RA-8858: a session that "Sign out everywhere" ended stays ended on every path
 * that reads the session cookie itself.
 *
 * These tests use a REAL encoded session cookie, the REAL next-auth/jwt getToken
 * and a real NextRequest. Only Prisma and getServerSession are stubbed:
 * getServerSession returns what NextAuth returns once the jwt callback has
 * stripped a revoked token (a session with no user).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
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

  it("throws when the revoke lookup fails, so callers choose their own answer", async () => {
    findFirst.mockRejectedValue(new Error("database unavailable"));
    await expect(liveSessionToken(requestWith(await cookieFor()))).rejects.toThrow();
  });
});

// The class, not the instances: a route or helper that decodes the session
// cookie itself must go through liveSessionToken(), or it skips the revoke
// check. proxy.ts (the repo root, not scanned) only gates pages.
describe("one reader of the session cookie in app/ and lib/", () => {
  const repoRoot = path.resolve(__dirname, "../../..");
  const OWNER = path.join("lib", "auth", "session-revocation.ts");

  function sourceFiles(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === "__tests__" || entry.startsWith(".")) continue;
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
      else if (/\.(ts|tsx)$/.test(entry) && !/\.test\.tsx?$/.test(entry)) out.push(full);
    }
    return out;
  }

  it("only lib/auth/session-revocation.ts calls next-auth's getToken", () => {
    const callers: string[] = [];
    for (const file of [
      ...sourceFiles(path.join(repoRoot, "app")),
      ...sourceFiles(path.join(repoRoot, "lib")),
    ]) {
      const text = readFileSync(file, "utf8");
      if (!text.includes('from "next-auth/jwt"')) continue;
      if (/\bgetToken\s*\(/.test(text)) callers.push(path.relative(repoRoot, file));
    }
    expect(callers).toEqual([OWNER]);
  });
});

describe("GET /api/claims/google-drive-token", () => {
  it("refuses a revoked cookie", async () => {
    revokedAt(MINTED_AT + 60);
    const res = await googleDriveToken(requestWith(await cookieFor()));
    expect(res.status).toBe(401);
  });

  it("control: answers a live cookie", async () => {
    const res = await googleDriveToken(requestWith(await cookieFor()));
    expect(res.status).toBe(200);
  });
});
