/**
 * RA-8667 item 2: while "Preview as customer" is on, the server refuses every
 * request that could start a checkout, create a Stripe customer or write an
 * entitlement. The routes are found by reading the code, so a new one that is
 * not on the refused list (lib/billing/addon-preview-guard.ts) fails here.
 */
import { readFileSync, readdirSync } from "fs";
import { join, resolve } from "path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-auth/jwt", () => ({ getToken: vi.fn() }));
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/trial-handling", () => ({
  getTrialStatus: vi.fn().mockResolvedValue({ showHardWall: false }),
}));

import { getToken } from "next-auth/jwt";
import { proxy } from "../../proxy";
import {
  ADDON_PREVIEW_COOKIE,
  ADDON_PREVIEW_REFUSAL,
  billingWriteRefusedInPreview,
} from "@/lib/billing/addon-preview-guard";

const ROOT = resolve(__dirname, "../..");
const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;

/** A Stripe call that changes something: a customer, a checkout, a plan. */
const STRIPE_WRITE =
  /\bstripe\w*\s*(?:\(\s*\))?\s*[!?]?\s*\.[\w.\s?!]*\.\s*(?:create|update|cancel|del|expire|pay|resume|release|finalize|void|send|deauthorize|attach|detach|capture|confirm|refund|modify)\w*\s*\(/i;
const ENTITLEMENT_WRITE =
  /featureEntitlement\s*\.\s*(?:create|update|upsert|delete)\w*\s*\(|(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+"FeatureEntitlement"/i;

function sources(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const path = `${dir}/${e.name}`;
    if (e.isDirectory()) return e.name === "__tests__" ? [] : sources(path);
    return /\.tsx?$/.test(e.name) && !/\.test\./.test(e.name) ? [path] : [];
  });
}
const code = (path: string) =>
  readFileSync(join(ROOT, path), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");

/**
 * The lib files that write to Stripe or to an entitlement, with the exports
 * that only read. Every other exported function counts as a writer.
 */
const LIB_WRITER_FILES: Record<string, readonly string[]> = {
  "lib/billing/founding-trial-grant.ts": [
    "isComplimentaryEntitlement",
    "isStripeKeyRefused",
    "stripeHistoryOnRecord",
    "addonBillingConflicts",
    "verifiedAbrEntity",
    "standingFounderOverride",
    "foundingTrialCurrentState",
  ],
  "lib/billing/fulfill-recurring-addon.ts": [],
  "lib/billing/technician-seats.ts": [
    "seatWorkspaceFor",
    "technicianSeatUsage",
    "isTrialSeatLocked",
    "seatsNeededToBuy",
  ],
  "lib/v1/reference-claim-exit-spine.ts": [],
};

/** Lib files that call a writer, and are only reached from exempt routes. */
const LIB_CALLERS: readonly string[] = ["lib/v1/reference-claim-fixture.ts"];

/** Routes the preview does not refuse, each with the reason it cannot matter. */
const EXEMPT: readonly { path: RegExp; methods: readonly string[]; reason: string }[] = [
  {
    path: /^\/api\/webhooks\//,
    methods: ["GET", "POST"],
    reason: "Called by Stripe with a signature. No browser cookie, no signed-in account.",
  },
  {
    path: /^\/api\/cron\//,
    methods: ["GET", "POST"],
    reason: "Called by the scheduler with its secret, with no signed-in account.",
  },
  {
    path: /^\/api\/test\//,
    methods: ["GET", "POST", "DELETE"],
    reason: "Test fixtures; they answer 404 in production.",
  },
  {
    path: /^\/api\/user\/profile$/,
    methods: ["GET", "PUT"],
    reason:
      "Makes a Stripe customer only when the account has no User row. The preview needs an ADMIN row read from the database.",
  },
];

/** Reading methods on a flagged route that write nothing to billing. */
const READS: Record<string, string> = {
  "/api/subscription GET": "Writes only with ?refresh, which is refused (tested below).",
  "/api/team/invites GET": "Lists invites.",
  "/api/invites/x GET": "Reads one invite.",
};

const routePath = (file: string) =>
  file
    .replace(/^app/, "")
    .replace(/\/route\.tsx?$/, "")
    .replace(/\[[^\]]+\]/g, "x")
    .replace(/\/\([^)]+\)/g, "");
const exportedMethods = (src: string) =>
  METHODS.filter((m) =>
    new RegExp(
      `export\\s+(?:async\\s+function|function|const|let|var)\\s+${m}\\b|export\\s*\\{[^}]*\\b${m}\\b[^}]*\\}`,
    ).test(src),
  );
const asUrl = (path: string) => new URL(`http://test${path}`);

const libFiles = sources("lib");
const writerNames = Object.entries(LIB_WRITER_FILES).flatMap(([file, readers]) =>
  [...code(file).matchAll(/export\s+(?:async\s+)?function\s+(\w+)/g)]
    .map((m) => m[1])
    .filter((name) => !readers.includes(name)),
);
const WRITER_CALL = new RegExp(`\\b(?:${writerNames.join("|")})\\b`);
const LIB_CALLER_IMPORT = /lib\/v1\/reference-claim-fixture["']/;

const flagged = sources("app/api")
  .filter((f) => /\/route\.tsx?$/.test(f))
  .map((file) => ({ file, src: code(file) }))
  .filter(
    ({ src }) =>
      STRIPE_WRITE.test(src) ||
      ENTITLEMENT_WRITE.test(src) ||
      WRITER_CALL.test(src) ||
      LIB_CALLER_IMPORT.test(src),
  );

describe("every billing-writing route is refused or exempt", () => {
  it("the search finds the routes it must find (positive control)", () => {
    const found = flagged.map((f) => routePath(f.file));
    for (const path of [
      "/api/addons/checkout",
      "/api/addons/verify",
      "/api/create-checkout-session",
      "/api/checkout-lifetime",
      "/api/invoices/x/checkout",
      "/api/subscription",
      "/api/subscription/portal",
      "/api/billing/connect/onboard",
      "/api/admin/founding-trial",
      "/api/team/invites",
      "/api/team/members/x",
      "/api/webhooks/stripe",
    ]) {
      expect(found).toContain(path);
    }
    expect(writerNames).toEqual(
      expect.arrayContaining([
        "fulfillRecurringAddonFromSession",
        "syncRecurringAddonsFromStripe",
        "applyRecurringAddonSubscription",
        "runFoundingTrialGrant",
        "assertTechnicianSeatAvailable",
      ]),
    );
  });

  it("the lib files that write billing are exactly the known ones", () => {
    const direct = libFiles.filter((f) => {
      const src = code(f);
      return STRIPE_WRITE.test(src) || ENTITLEMENT_WRITE.test(src);
    });
    expect(direct.sort()).toEqual(Object.keys(LIB_WRITER_FILES).sort());
  });

  it("the lib files that call a writer are exactly the known ones", () => {
    const callers = libFiles.filter(
      (f) => !(f in LIB_WRITER_FILES) && WRITER_CALL.test(code(f)),
    );
    expect(callers.sort()).toEqual([...LIB_CALLERS].sort());
  });

  it("no screen, page or server action writes billing outside a route", () => {
    const outside = [...sources("app"), ...sources("components")].filter(
      (f) => !(/^app\/api\//.test(f) && /\/route\.tsx?$/.test(f)),
    );
    const bad = outside.filter((f) => {
      const src = code(f);
      return (
        ENTITLEMENT_WRITE.test(src) ||
        WRITER_CALL.test(src) ||
        (STRIPE_WRITE.test(src) && src.includes("@/lib/stripe"))
      );
    });
    expect(bad).toEqual([]);
  });

  it("each exported method is refused, a listed read, or exempt", () => {
    const missing: string[] = [];
    const usedReads = new Set<string>();
    for (const { file, src } of flagged) {
      const path = routePath(file);
      const methods = exportedMethods(src);
      expect(methods.length, `${file}: no exported method found`).toBeGreaterThan(0);
      for (const method of methods) {
        if (billingWriteRefusedInPreview(method, asUrl(path))) continue;
        if (EXEMPT.some((e) => e.path.test(path) && e.methods.includes(method))) continue;
        const key = `${path} ${method}`;
        if (key in READS) usedReads.add(key);
        else missing.push(key);
      }
    }
    expect(missing).toEqual([]);
    // A stale entry would hide a route that no longer matches it.
    expect([...usedReads].sort()).toEqual(Object.keys(READS).sort());
  });

  it("a refresh of the subscription is refused in every spelling", () => {
    for (const q of ["refresh=true", "refresh=1", "refresh", "a=b&refresh=true"]) {
      expect(billingWriteRefusedInPreview("GET", asUrl(`/api/subscription?${q}`))).toBe(true);
    }
    expect(billingWriteRefusedInPreview("GET", asUrl("/api/subscription"))).toBe(false);
  });

  it("reads, the catalogue and its switch stay open", () => {
    for (const [method, path] of [
      ["GET", "/api/addons/catalog"],
      ["PUT", "/api/addons/catalog"],
      ["GET", "/api/addons/purchases"],
      ["GET", "/api/team/members"],
      ["POST", "/api/reports"],
      ["POST", "/api/auth/signout"],
    ]) {
      expect(billingWriteRefusedInPreview(method, asUrl(path)), `${method} ${path}`).toBe(false);
    }
  });
});

function request(path: string, method: string, cookie?: string) {
  const parsed = asUrl(path);
  return {
    nextUrl: {
      pathname: parsed.pathname,
      origin: "http://test",
      clone: () => asUrl(path),
      search: parsed.search,
      searchParams: parsed.searchParams,
    },
    url: parsed.href,
    method,
    headers: new Headers({ origin: "http://test", ...(cookie ? { cookie } : {}) }),
  } as never;
}
const signedIn = (sub: string | null) =>
  vi.mocked(getToken).mockResolvedValue(
    (sub
      ? { sub, role: "ADMIN", setupCompletedAt: "2026-01-01T00:00:00.000Z" }
      : null) as never,
  );
const on = (id: string) => `${ADDON_PREVIEW_COOKIE}=${encodeURIComponent(id)}`;

describe("proxy", () => {
  beforeEach(() => vi.clearAllMocks());

  const refusedCalls: [string, string][] = [
    ["POST", "/api/addons/checkout"],
    ["POST", "/api/addons/checkout/"],
    ["POST", "/api/addons/%63heckout"],
    ["POST", "/api/addons/verify"],
    ["POST", "/api/addons/check-pending"],
    ["POST", "/api/create-checkout-session"],
    ["POST", "/api/checkout-lifetime"],
    ["POST", "/api/cancel-subscription"],
    ["POST", "/api/reactivate-subscription"],
    ["POST", "/api/verify-subscription"],
    ["POST", "/api/check-active-subscription"],
    ["POST", "/api/subscription/portal"],
    ["GET", "/api/subscription?refresh=true"],
    ["POST", "/api/billing/connect/onboard"],
    ["GET", "/api/billing/connect/return?workspaceId=w"],
    ["POST", "/api/invoices/inv-1/checkout"],
    ["POST", "/api/revenue/job-file-audit/checkout"],
    ["POST", "/api/account/delete"],
    ["POST", "/api/admin/founding-trial"],
    ["POST", "/api/team/invites"],
    ["PATCH", "/api/team/members/u1"],
    ["DELETE", "/api/team/members/u1"],
    ["POST", "/api/invites/token-1"],
  ];

  it.each(refusedCalls)("%s %s: refused while the preview is on", async (method, path) => {
    signedIn("founder-1");
    const reply = await proxy(request(path, method, on("founder-1")));
    expect(reply.status).toBe(409);
    expect(await reply.json()).toEqual({
      error: { code: "CONFLICT", message: ADDON_PREVIEW_REFUSAL },
    });
  });

  it("every found route: refused through the proxy too, unless exempt or a read", async () => {
    signedIn("founder-1");
    for (const { file, src } of flagged) {
      const path = routePath(file);
      for (const method of exportedMethods(src)) {
        if (`${path} ${method}` in READS) continue;
        if (EXEMPT.some((e) => e.path.test(path) && e.methods.includes(method))) continue;
        const reply = await proxy(request(path, method, on("founder-1")));
        expect(reply.status, `${method} ${path}`).toBe(409);
      }
    }
  });

  it.each([
    ["no cookie", undefined, "founder-1"],
    ["another account's cookie", on("support-2"), "founder-1"],
    ["signed out", on("founder-1"), null],
    ["an empty cookie", `${ADDON_PREVIEW_COOKIE}=`, "founder-1"],
  ])("%s: the request goes through as before", async (_label, cookie, sub) => {
    signedIn(sub);
    for (const [method, path] of refusedCalls) {
      const reply = await proxy(request(path, method, cookie));
      expect(reply.status, `${method} ${path}`).not.toBe(409);
    }
  });

  it("covers every /api path, so the refusal always runs", async () => {
    const { config } = await import("../../proxy");
    expect(config.matcher).toContain("/api/:path*");
  });
});
