/**
 * RA-8755: the session cookie the app writes is the cookie every reader reads.
 *
 * Before this change lib/auth.ts named the cookie from NODE_ENV while the
 * getToken() readers (proxy.ts, getApiSession, the offline boundary) let
 * NextAuth pick a name from NEXTAUTH_URL. A production build served over plain
 * http (CI, a local `next start`) therefore wrote `__Secure-next-auth.session-token`
 * and read `next-auth.session-token`, and every signed-in page went to /login.
 *
 * The behavioural tests use the REAL next-auth/jwt getToken and a real
 * NextRequest, so they fail on the old readers. The production tests pin the
 * name a production build has always used, so existing sessions keep working.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encode } from "next-auth/jwt";
import { NextRequest } from "next/server";

// lib/auth.ts pulls in Prisma, bcrypt and the providers; none of them matter to
// the cookie block, so they are stubbed (same set as auth-remember-me.test.ts).
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: vi.fn(), update: vi.fn() },
    securityEvent: { findFirst: vi.fn().mockResolvedValue(null) },
  },
}));
vi.mock("bcryptjs", () => ({ default: { compare: vi.fn().mockResolvedValue(true) } }));
vi.mock("@next-auth/prisma-adapter", () => ({ PrismaAdapter: () => ({}) }));
vi.mock("next-auth/providers/google", () => ({ default: vi.fn(() => ({})) }));
vi.mock("next-auth/providers/apple", () => ({ default: vi.fn(() => ({})) }));
vi.mock("next-auth/providers/credentials", () => ({ default: vi.fn(() => ({})) }));
vi.mock("@/lib/auth/account-tokens", () => ({ encryptAccountTokens: (a: unknown) => a }));
vi.mock("@/lib/security-audit", () => ({
  logSecurityEvent: vi.fn(),
  getAccountLockoutStatus: vi.fn().mockResolvedValue({ locked: false }),
}));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: vi.fn().mockResolvedValue(null) }));
vi.mock("@/lib/trial-handling", () => ({
  getTrialStatus: vi.fn().mockResolvedValue({ showHardWall: false }),
}));
const { getServerSession } = vi.hoisted(() => ({ getServerSession: vi.fn() }));
vi.mock("next-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next-auth")>()),
  getServerSession,
}));

const SECRET = "ra-8755-test-secret-not-real";
// The literal names, written out on purpose: these tests must fail if the
// owner module ever changes what a production build calls its cookie.
const PROD_NAME = "__Secure-next-auth.session-token";
const DEV_NAME = "next-auth.session-token";

async function sessionJwt(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return encode({
    secret: SECRET,
    maxAge: 3600,
    token: {
      sub: "user-ra8755",
      email: "owner@example.test",
      role: "ADMIN",
      mintedAt: now,
      customExp: now + 3600,
      needsOnboarding: false,
      revocationChecked: true,
      setupCompletedAt: "2026-01-01T00:00:00.000Z",
    },
  });
}

function dashboardRequest(origin: string, cookie?: string): NextRequest {
  return new NextRequest(`${origin}/dashboard`, {
    headers: cookie ? { cookie } : {},
  });
}

function redirectsToLogin(res: Response): boolean {
  const location = res.headers.get("location");
  return location !== null && new URL(location).pathname === "/login";
}

async function freshModules() {
  vi.resetModules();
  const owner = await import("@/lib/auth/session-cookie");
  const { proxy } = await import("../../../proxy");
  const { getApiSession } = await import("@/lib/auth/get-api-session");
  const { authOptions } = await import("@/lib/auth");
  return { owner, proxy, getApiSession, authOptions };
}

beforeEach(() => {
  vi.stubEnv("NEXTAUTH_SECRET", SECRET);
  getServerSession.mockReset();
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("a production build served over plain http (CI, local next start)", () => {
  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXTAUTH_URL", "http://localhost:3000");
  });

  it("names the cookie the way authOptions writes it", async () => {
    const { owner, authOptions } = await freshModules();
    expect(owner.sessionCookieName()).toBe(PROD_NAME);
    expect(authOptions.cookies?.sessionToken?.name).toBe(PROD_NAME);
    expect(authOptions.cookies?.sessionToken?.options.secure).toBe(true);
  });

  it("proxy.ts lets the written cookie through to /dashboard", async () => {
    const { proxy } = await freshModules();
    const res = await proxy(dashboardRequest("http://localhost:3000", `${PROD_NAME}=${await sessionJwt()}`));
    expect(redirectsToLogin(res), `redirected to ${res.headers.get("location")}`).toBe(false);
  });

  it("control: proxy.ts still sends a request with no cookie to /login", async () => {
    const { proxy } = await freshModules();
    const res = await proxy(dashboardRequest("http://localhost:3000"));
    expect(redirectsToLogin(res)).toBe(true);
  });

  it("control: proxy.ts does not accept the development name in a production build", async () => {
    const { proxy } = await freshModules();
    const res = await proxy(dashboardRequest("http://localhost:3000", `${DEV_NAME}=${await sessionJwt()}`));
    expect(redirectsToLogin(res)).toBe(true);
  });

  it("getApiSession's token fallback reads the written cookie", async () => {
    getServerSession.mockResolvedValue(null);
    const { getApiSession } = await freshModules();
    const session = await getApiSession(dashboardRequest("http://localhost:3000", `${PROD_NAME}=${await sessionJwt()}`));
    expect(session?.user?.id).toBe("user-ra8755");
  });
});

describe("real production (https) is unchanged", () => {
  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXTAUTH_URL", "https://restoreassist.app");
  });

  it("keeps the __Secure- name and the Secure flag", async () => {
    const { owner, authOptions } = await freshModules();
    expect(owner.sessionCookieName()).toBe(PROD_NAME);
    expect(owner.sessionCookieSecure()).toBe(true);
    expect(authOptions.cookies?.sessionToken?.name).toBe(PROD_NAME);
    expect(authOptions.cookies?.sessionToken?.options.secure).toBe(true);
  });

  it("an existing signed-in session cookie still opens /dashboard", async () => {
    const { proxy } = await freshModules();
    const res = await proxy(dashboardRequest("https://restoreassist.app", `${PROD_NAME}=${await sessionJwt()}`));
    expect(redirectsToLogin(res), `redirected to ${res.headers.get("location")}`).toBe(false);
  });
});

describe("development (next dev)", () => {
  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("NEXTAUTH_URL", "http://localhost:3000");
  });

  it("uses the plain name without the Secure flag, as before", async () => {
    const { owner, authOptions } = await freshModules();
    expect(owner.sessionCookieName()).toBe(DEV_NAME);
    expect(owner.sessionCookieSecure()).toBe(false);
    expect(authOptions.cookies?.sessionToken?.name).toBe(DEV_NAME);
  });

  it("proxy.ts lets the plain cookie through to /dashboard", async () => {
    const { proxy } = await freshModules();
    const res = await proxy(dashboardRequest("http://localhost:3000", `${DEV_NAME}=${await sessionJwt()}`));
    expect(redirectsToLogin(res), `redirected to ${res.headers.get("location")}`).toBe(false);
  });
});

// ── Every reader and writer goes through the owner ──────────────────────────
const repoRoot = path.resolve(__dirname, "../../..");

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

const scanned = [
  ...sourceFiles(path.join(repoRoot, "app")),
  ...sourceFiles(path.join(repoRoot, "lib")),
  path.join(repoRoot, "proxy.ts"),
];

describe("one owner for the session cookie name", () => {
  it("every getToken() call passes the owner's cookie name", () => {
    const offenders: string[] = [];
    let calls = 0;
    for (const file of scanned) {
      const text = readFileSync(file, "utf8");
      if (!text.includes('from "next-auth/jwt"')) continue;
      for (const m of text.matchAll(/\bgetToken\(\{[^}]*\}\)/g)) {
        calls += 1;
        if (!m[0].includes("cookieName: sessionCookieName()")) {
          offenders.push(`${path.relative(repoRoot, file)}: ${m[0].replace(/\s+/g, " ")}`);
        }
      }
    }
    // proxy.ts has five; lib/auth/session-revocation.ts has the one call every
    // identity reader goes through (RA-8858).
    expect(calls).toBeGreaterThanOrEqual(6);
    expect(offenders).toEqual([]);
  });

  it("no file outside the owner spells the cookie name", () => {
    const literal = /["'`](?:__Secure-)?next-auth\.session-token["'`]/;
    // Analytics reads the plain name only and stores it as a session id; giving
    // it the production name would start writing session tokens into analytics
    // rows, so it is left as it was and tracked separately.
    const allowed = new Set(["lib/auth/session-cookie.ts", "app/api/video/engagement/route.ts"]);
    const offenders = scanned
      .map((f) => path.relative(repoRoot, f))
      .filter((rel) => !allowed.has(rel))
      .filter((rel) => literal.test(readFileSync(path.join(repoRoot, rel), "utf8")));
    expect(offenders).toEqual([]);
  });
});
