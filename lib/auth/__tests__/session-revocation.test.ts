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
import ts from "typescript";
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

// The class, not the instances: a route or helper that decodes the session
// cookie itself must go through liveSessionToken(), or it skips the revoke
// check. This is an allow-list read from the TypeScript syntax tree, not a text
// search: outside the owner and proxy.ts (edge page gates, no identity), a file
// may take only `encode` (cookie writers) and the `JWT` type from
// next-auth/jwt. Any other name under any alias, a namespace or default import,
// a re-export, require() or a dynamic import() of the module is refused.
const JWT_MODULE = /^next-auth\/jwt(\/|$)/;
const ALLOWED_JWT_NAMES = new Set(["encode", "JWT"]);

function jwtModuleViolations(fileName: string, text: string): string[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const isJwtModule = (node: ts.Node | undefined) =>
    !!node && ts.isStringLiteralLike(node) && JWT_MODULE.test(node.text);

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && isJwtModule(node.moduleSpecifier)) {
      const clause = node.importClause;
      if (clause?.name) found.push("default import");
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) found.push("namespace import");
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          const imported = (el.propertyName ?? el.name).text;
          if (!ALLOWED_JWT_NAMES.has(imported)) found.push(`imports ${imported}`);
        }
      }
      if (!clause) found.push("side-effect import");
    } else if (ts.isExportDeclaration(node) && isJwtModule(node.moduleSpecifier)) {
      found.push("re-export");
    } else if (ts.isImportEqualsDeclaration(node)) {
      const ref = node.moduleReference;
      if (ts.isExternalModuleReference(ref) && isJwtModule(ref.expression)) {
        found.push("import = require");
      }
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const dynamic = callee.kind === ts.SyntaxKind.ImportKeyword;
      const required = ts.isIdentifier(callee) && callee.text === "require";
      if ((dynamic || required) && node.arguments.some((a) => isJwtModule(a))) {
        found.push(dynamic ? "dynamic import" : "require");
      }
    } else if (ts.isImportTypeNode(node)) {
      const arg = node.argument;
      if (ts.isLiteralTypeNode(arg) && isJwtModule(arg.literal)) {
        const q = node.qualifier;
        const name = q && ts.isIdentifier(q) ? q.text : undefined;
        if (!name || !ALLOWED_JWT_NAMES.has(name)) found.push("import type of another name");
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe("one reader of the session cookie in app/ and lib/", () => {
  const repoRoot = path.resolve(__dirname, "../../..");
  const ALLOWED_READERS = new Set([path.join("lib", "auth", "session-revocation.ts")]);

  function sourceFiles(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === "__tests__" || entry.startsWith(".")) continue;
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
      else if (/\.(ts|tsx|mts|cts|js|mjs|cjs|jsx)$/.test(entry) && !/\.test\.[cm]?[jt]sx?$/.test(entry)) {
        out.push(full);
      }
    }
    return out;
  }

  // Each planted reader must be caught, or the scan below proves nothing.
  it.each([
    ["an aliased, single-quoted import", "import { getToken as rawCookie } from 'next-auth/jwt';"],
    ["a direct import", 'import { getToken } from "next-auth/jwt";'],
    ["decode", 'import { decode } from "next-auth/jwt";'],
    ["a namespace import", 'import * as jwt from "next-auth/jwt";'],
    ["a default import", 'import jwt from "next-auth/jwt";'],
    ["a re-export", 'export { getToken } from "next-auth/jwt";'],
    ["a star re-export", 'export * from "next-auth/jwt";'],
    ["a dynamic import", 'const m = await import("next-auth/jwt");'],
    ["a template-literal dynamic import", "const m = await import(`next-auth/jwt`);"],
    ["require()", 'const { getToken } = require("next-auth/jwt");'],
    ["import = require", 'import jwt = require("next-auth/jwt");'],
    ["a subpath", 'import { getToken } from "next-auth/jwt/index";'],
  ])("the scan catches %s", (_label, planted) => {
    expect(jwtModuleViolations("planted.ts", planted)).not.toEqual([]);
  });

  it.each([
    ['import { encode } from "next-auth/jwt";'],
    ['import { encode as encodeJwt } from "next-auth/jwt";'],
    ['import type { JWT } from "next-auth/jwt";'],
    ['type T = import("next-auth/jwt").JWT;'],
  ])("control: the scan allows a cookie writer or the type: %s", (allowed) => {
    expect(jwtModuleViolations("allowed.ts", allowed)).toEqual([]);
  });

  it("only lib/auth/session-revocation.ts reads the session cookie", () => {
    const readers: string[] = [];
    for (const file of [
      ...sourceFiles(path.join(repoRoot, "app")),
      ...sourceFiles(path.join(repoRoot, "lib")),
      ...sourceFiles(path.join(repoRoot, "components")),
    ]) {
      const rel = path.relative(repoRoot, file);
      if (ALLOWED_READERS.has(rel)) continue;
      const text = readFileSync(file, "utf8");
      if (!text.includes("next-auth/jwt")) continue;
      const found = jwtModuleViolations(file, text);
      if (found.length) readers.push(`${rel}: ${found.join(", ")}`);
    }
    expect(readers).toEqual([]);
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
