/**
 * D-03 (audit 2026-12-21) — production-only safety guards keyed on
 * `VERCEL_ENV === "production"`, which DigitalOcean never sets.
 *
 * Production runs on DigitalOcean App Platform (.do/app.yaml): NODE_ENV is
 * "production", NEXTAUTH_URL is https://restoreassist.app, and there is no
 * VERCEL_ENV. So on the real production app:
 *   - ALLOW_TEST_HELPERS=true ALONE opened "sign in as anyone" (sign-in-as,
 *     sign-in-google-as, seed-*) — the RA-6940 "two misconfigurations" rule
 *     had silently become one;
 *   - INTEGRATION_DEV_MODE=true ALONE swapped real OAuth for mock flows.
 * Neither flag is set in .do/app.yaml today, so this was latent, not live.
 *
 * Each case below runs the guard under the environment DigitalOcean actually
 * gives the app, with no VERCEL_ENV.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const repoRoot = join(__dirname, "..", "..");

/** The runtime environment .do/app.yaml gives production. No VERCEL_ENV. */
function stubDigitalOceanProduction() {
  vi.stubEnv("VERCEL_ENV", "");
  vi.stubEnv("VERCEL", "");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("NEXTAUTH_URL", "https://restoreassist.app");
  vi.stubEnv("ALLOWED_APP_HOSTS", "restoreassist.app,www.restoreassist.app");
}

/** CI's `next start` E2E job: production build, localhost, no VERCEL_ENV. */
function stubCiNextStart() {
  vi.stubEnv("VERCEL_ENV", "");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("NEXTAUTH_URL", "http://localhost:3000");
  vi.stubEnv("ALLOWED_APP_HOSTS", "");
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("D-03 — test-helper guard on DigitalOcean production", () => {
  it("blocks sign-in-as on DigitalOcean production when only ALLOW_TEST_HELPERS is set", async () => {
    stubDigitalOceanProduction();
    vi.stubEnv("ALLOW_TEST_HELPERS", "true");
    const { testHelpersBlocked } = await import("@/app/api/test/_helpers");
    expect(testHelpersBlocked()).toBe(true);
  });

  it("blocks the real production host even with BOTH opt-in flags set", async () => {
    stubDigitalOceanProduction();
    vi.stubEnv("ALLOW_TEST_HELPERS", "true");
    vi.stubEnv("ALLOW_TEST_HELPERS_IN_PROD_ENV", "true");
    const { testHelpersBlocked } = await import("@/app/api/test/_helpers");
    expect(testHelpersBlocked()).toBe(true);
  });

  it("blocks any production build that has not opted in with the second flag", async () => {
    stubCiNextStart();
    vi.stubEnv("ALLOW_TEST_HELPERS", "true");
    const { testHelpersBlocked } = await import("@/app/api/test/_helpers");
    expect(testHelpersBlocked()).toBe(true);
  });

  it("still allows a CI production build on localhost that sets both flags", async () => {
    stubCiNextStart();
    vi.stubEnv("ALLOW_TEST_HELPERS", "true");
    vi.stubEnv("ALLOW_TEST_HELPERS_IN_PROD_ENV", "true");
    const { testHelpersBlocked } = await import("@/app/api/test/_helpers");
    expect(testHelpersBlocked()).toBe(false);
  });

  it("seed-trial-user refuses on DigitalOcean production before touching the database", async () => {
    stubDigitalOceanProduction();
    vi.stubEnv("ALLOW_TEST_HELPERS", "true");
    const create = vi.fn();
    vi.doMock("@/lib/prisma", () => ({ prisma: { user: { create } } }));
    const { POST } = await import("@/app/api/test/seed-trial-user/route");
    const res = await POST(
      new NextRequest("http://localhost/api/test/seed-trial-user", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ daysUntilExpiry: 3 }),
      }),
    );
    expect(res.status).toBe(403);
    expect(create).not.toHaveBeenCalled();
    vi.doUnmock("@/lib/prisma");
  });
});

describe("D-03 — every test-only route uses the shared guard", () => {
  it("each app/api/test/**/route.ts calls testHelpersBlocked()", () => {
    const routes: string[] = [];
    const walkRoutes = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (entry === "__tests__") continue;
        if (statSync(full).isDirectory()) walkRoutes(full);
        else if (entry === "route.ts") routes.push(full);
      }
    };
    walkRoutes(join(repoRoot, "app", "api", "test"));
    expect(routes.length).toBeGreaterThan(5);
    const unguarded = routes
      .filter((f) => !readFileSync(f, "utf8").includes("testHelpersBlocked()"))
      .map((f) => f.replace(`${repoRoot}/`, ""));
    expect(unguarded).toEqual([]);
  });
});

describe("D-03 — INTEGRATION_DEV_MODE on DigitalOcean production", () => {
  it("refuses to load mock OAuth on DigitalOcean production", async () => {
    stubDigitalOceanProduction();
    vi.stubEnv("INTEGRATION_DEV_MODE", "true");
    await expect(import("@/lib/integrations/dev-mode")).rejects.toThrow(
      /INTEGRATION_DEV_MODE must not be enabled in production/,
    );
  });

  it("loads on DigitalOcean production when dev mode is off", async () => {
    stubDigitalOceanProduction();
    vi.stubEnv("INTEGRATION_DEV_MODE", "false");
    const mod = await import("@/lib/integrations/dev-mode");
    expect(mod.isIntegrationDevMode()).toBe(false);
  });
});

describe("D-03 — no security guard reads VERCEL_ENV alone", () => {
  // These files compare VERCEL_ENV to "production" but ALSO fall back to
  // NODE_ENV, so they are correct on DigitalOcean. Any new file must use
  // isProductionRuntime() from lib/deployment-environment.ts instead.
  const ALLOWED = new Set([
    "lib/deployment-environment.ts",
    "lib/stripe.ts",
    "lib/credential-vault.ts",
  ]);
  const VERCEL_PROD = /VERCEL_ENV\s*===?\s*["']production["']/;

  function walk(dir: string, acc: string[] = []): string[] {
    for (const entry of readdirSync(dir)) {
      if (["node_modules", "__tests__", ".next"].includes(entry)) continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full, acc);
      else if (/\.(ts|tsx|mjs)$/.test(entry) && !/\.test\./.test(entry))
        acc.push(full);
    }
    return acc;
  }

  it("only the allow-listed files compare VERCEL_ENV to production, and each also checks NODE_ENV", () => {
    const offenders: string[] = [];
    for (const dir of ["app", "lib"]) {
      for (const file of walk(join(repoRoot, dir))) {
        const rel = file.replace(`${repoRoot}/`, "");
        const code = readFileSync(file, "utf8")
          .split("\n")
          .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
          .join("\n");
        if (!VERCEL_PROD.test(code)) continue;
        if (!ALLOWED.has(rel) || !code.includes("NODE_ENV"))
          offenders.push(rel);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("the scan sees a VERCEL_ENV-only guard (negative control)", () => {
    expect(VERCEL_PROD.test('process.env.VERCEL_ENV === "production"')).toBe(
      true,
    );
  });
});
