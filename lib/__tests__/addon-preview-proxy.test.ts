/**
 * RA-8667 item 2: while "Preview as customer" is on, the server refuses every
 * request that changes anything, except a short allowed list
 * (lib/billing/addon-preview-guard.ts). So no request can start a checkout,
 * create a Stripe customer or write an entitlement, and a new route is refused
 * without anyone listing it. A read can write billing too: those reads are found
 * by reading the code, and one that is not refused fails here.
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
  refusedInPreview,
} from "@/lib/billing/addon-preview-guard";

const ROOT = resolve(__dirname, "../..");
const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
const isRead = (method: string) => method === "GET" || method === "HEAD";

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
    "foundingTrialGrantInProgress",
    "ownerHasFoundingTrial",
  ],
  // Closes a Checkout session it withholds, for both checkout routes.
  "lib/billing/founding-trial-checkout-guard.ts": [],
  "lib/billing/fulfill-recurring-addon.ts": ["hasOpenSeatSubscription"],
  // Makes the buyer's one Stripe customer, for every checkout route.
  "lib/billing/stripe-customer.ts": [],
  "lib/billing/technician-seats.ts": [
    "seatWorkspaceFor",
    "technicianSeats",
    "technicianSeatUsage",
    "isTrialSeatLocked",
  ],
  // Opens and closes the Checkout session for both invoice checkout routes.
  "lib/invoices/checkout-session.ts": [],
  // Closing or reopening a Founding Trial switches its free add-ons off or on.
  "lib/founding-trial/enrolment.ts": [],
  "lib/v1/reference-claim-exit-spine.ts": [],
};

/** A write to the plan and credit fields on a user, an organisation or a workspace. */
const PLAN_TABLE_WRITE =
  /\.\s*(?:user|organization|workspace)\s*\.\s*(?:create|update|upsert)\w*\s*\(/;
const PLAN_FIELD =
  /\b(?:subscriptionStatus|subscriptionPlan|subscriptionId|stripeCustomerId|creditsRemaining|lifetimeAccess|trialEndsAt|subscriptionEndsAt|addonReports|signupBonusApplied|nextBillingDate|lastBillingDate)\s*:(?!\s*true\b)/;
const writesPlan = (src: string) => PLAN_TABLE_WRITE.test(src) && PLAN_FIELD.test(src);
const STRIPE_CLIENT = /["']@\/lib\/stripe["']|["']stripe["']|\bgetStripe\b/;

/**
 * Lib files that call a writer. A route that imports one counts as a billing
 * writer too (LIB_CALLER_IMPORT). The accounting and Stripe processors close an
 * invoice's stale Checkout session after recording a payment.
 */
const LIB_CALLERS: readonly string[] = [
  "lib/integrations/xero/webhook-processor.ts",
  "lib/invoices/external-payment.ts",
  "lib/invoices/left-open-checkouts.ts",
  "lib/invoices/reconcile-stripe-payment-intent.ts",
  "lib/v1/reference-claim-fixture.ts",
];

/** Routes no signed-in browser reaches, or that do not exist in production. */
const EXEMPT: readonly { path: RegExp; reason: string }[] = [
  {
    path: /^\/api\/cron\//,
    reason: "Called by the scheduler with its secret, with no signed-in account.",
  },
  { path: /^\/api\/test\//, reason: "Test fixtures; they answer 404 in production." },
];

/** Reads on a flagged route that stay open, each with what they can write. */
const READS: Record<string, string> = {
  "/api/user/profile":
    "Makes a Stripe customer only when the account has no User row; the preview needs an ADMIN row read from the database. Can mark an ended trial expired.",
  "/api/billing/trial-status":
    "Can mark an ended trial expired. No checkout, customer or entitlement.",
  "/api/reports/check-credits":
    "Can reset the monthly report counter. No checkout, customer or entitlement.",
  "/api/workspace/status":
    "Can give an owner without a workspace one. No checkout, customer or entitlement.",
  "/api/integrations/metrics":
    "Shares a file with the webhook queue, but only counts queued events. Writes nothing.",
  "/api/webhooks/process":
    "Its GET only counts queued events; the POST that processes them is refused. Writes nothing.",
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
/** Reach a writer through a caller above, so a route that imports one is flagged too. */
const LIB_CALLER_IMPORT = new RegExp(
  `(?:${LIB_CALLERS.map((f) => f.replace(/\.ts$/, "")).join("|")}|lib/integrations/webhook-processor|lib/jobs/webhook-queue)["']`,
);

const routes = sources("app/api")
  .filter((f) => /\/route\.tsx?$/.test(f))
  .map((file) => ({ file, src: code(file) }));

/** Routes whose code writes to Stripe or to an entitlement, whatever the method. */
const flagged = routes.filter(
  ({ src }) =>
    STRIPE_WRITE.test(src) ||
    ENTITLEMENT_WRITE.test(src) ||
    WRITER_CALL.test(src) ||
    LIB_CALLER_IMPORT.test(src),
);

/** The lib functions in files that write plan fields. A read that calls one may write. */
const planWriterNames = libFiles
  .filter((f) => writesPlan(code(f)))
  .flatMap((f) =>
    [...code(f).matchAll(/export\s+(?:async\s+)?function\s+(\w+)/g)].map((m) => m[1]),
  );
const PLAN_WRITER_CALL = new RegExp(`\\b(?:${planWriterNames.join("|")})\\s*\\(`);

/** A route file without its import lines and without its POST, PUT, PATCH and DELETE. */
function readPart(src: string): string {
  return src
    .replace(/\r/g, "")
    .split(/\n(?=(?:export\s+)?(?:async\s+)?(?:function|const|let|var|class|type|interface)\b)/)
    .filter(
      (p) => !/^export\s+(?:async\s+)?(?:function|const|let|var)\s+(?:POST|PUT|PATCH|DELETE)\b/.test(p),
    )
    .join("\n")
    .replace(/^import[\s\S]*?from\s+["'][^"']+["'];?$/gm, "");
}

/** Reads that could write billing: any GET beside the Stripe client, or whose own code writes. */
const flaggedReads = routes.filter(({ src }) => {
  if (!exportedMethods(src).some(isRead)) return false;
  const read = readPart(src);
  return (
    STRIPE_CLIENT.test(src) ||
    ENTITLEMENT_WRITE.test(read) ||
    WRITER_CALL.test(read) ||
    LIB_CALLER_IMPORT.test(src) ||
    writesPlan(read) ||
    PLAN_WRITER_CALL.test(read)
  );
});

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

  it("every change on every route is refused, except the allowed ones", () => {
    const open: string[] = [];
    for (const { file, src } of routes) {
      const path = routePath(file);
      for (const method of exportedMethods(src)) {
        if (isRead(method)) continue;
        if (!refusedInPreview(method, path)) open.push(`${method} ${path}`);
      }
    }
    expect(open.sort()).toEqual(["POST /api/properties/scrape", "PUT /api/addons/catalog"]);
    expect(routes.length).toBeGreaterThan(300);
  });

  it("no billing-writing route is among the allowed ones", () => {
    const allowed = ["/api/addons/catalog", "/api/properties/scrape", "/api/auth/[...nextauth]"];
    expect(flagged.map((f) => routePath(f.file)).filter((p) => allowed.includes(p))).toEqual([]);
    expect(flagged.map((f) => f.file)).not.toContain("app/api/auth/[...nextauth]/route.ts");
  });

  it("every read that could write billing is refused, a listed read, or exempt", () => {
    const missing: string[] = [];
    const usedReads = new Set<string>();
    for (const { file } of flaggedReads) {
      const path = routePath(file);
      if (refusedInPreview("GET", path)) continue;
      if (EXEMPT.some((e) => e.path.test(path))) continue;
      if (path in READS) usedReads.add(path);
      else missing.push(path);
    }
    expect(missing).toEqual([]);
    // A stale entry would hide a route that no longer matches it.
    expect([...usedReads].sort()).toEqual(Object.keys(READS).sort());
    // Positive control: the search finds the reads it must find.
    expect(flaggedReads.map((f) => routePath(f.file))).toEqual(
      expect.arrayContaining(["/api/subscription", "/api/billing/connect/return"]),
    );
  });

  it("the plan copied from Stripe is refused in every spelling, refresh or not", () => {
    for (const path of ["/api/subscription", "/api/subscription/", "/api/%73ubscription"]) {
      for (const method of ["GET", "HEAD", "get"]) {
        expect(refusedInPreview(method, path), `${method} ${path}`).toBe(true);
      }
    }
  });

  it("an unusual spelling of an allowed change is refused", () => {
    for (const [method, path] of [
      ["PUT", "/api/addons/catalog/"],
      ["PUT", "/api/addons%2Fcatalog"],
      ["POST", "/api/addons/catalog"],
      ["POST", "/api/auth/signout/../../addons/checkout"],
      ["POST", "/api/auth/register"],
      ["POST", "/api/properties/scrape/x"],
      ["POST", "/dashboard/addons"],
      ["PROPFIND", "/api/addons/checkout"],
    ]) {
      expect(refusedInPreview(method, path), `${method} ${path}`).toBe(true);
    }
  });

  it("reads, the switch, sign-out and the floor plan fetch stay open", () => {
    for (const [method, path] of [
      ["GET", "/api/addons/catalog"],
      ["PUT", "/api/addons/catalog"],
      ["GET", "/api/addons/purchases"],
      ["GET", "/api/team/members"],
      ["GET", "/dashboard/addons"],
      ["POST", "/api/properties/scrape"],
      ["POST", "/api/auth/signout"],
      ["POST", "/api/auth/callback/credentials"],
      ["POST", "/api/auth/session"],
    ]) {
      expect(refusedInPreview(method, path), `${method} ${path}`).toBe(false);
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
    ["GET", "/api/subscription"],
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
    ["POST", "/api/team/invites/inv1/resend"],
    ["POST", "/api/reports"],
    ["PUT", "/api/user/profile"],
    ["POST", "/api/some-route-not-written-yet"],
  ];

  it.each(refusedCalls)("%s %s: refused while the preview is on", async (method, path) => {
    signedIn("founder-1");
    const reply = await proxy(request(path, method, on("founder-1")));
    expect(reply.status).toBe(423);
    // Offline queues hold their writes instead of discarding them.
    expect(reply.headers.get("x-restoreassist-offline-paused")).toBe("1");
    expect(await reply.json()).toEqual({
      error: { code: "FEATURE_UNAVAILABLE", message: ADDON_PREVIEW_REFUSAL },
    });
  });

  it("every route that writes billing: refused through the proxy too", async () => {
    signedIn("founder-1");
    let checked = 0;
    for (const { file, src } of flagged) {
      const path = routePath(file);
      for (const method of exportedMethods(src)) {
        if (isRead(method)) continue;
        const reply = await proxy(request(path, method, on("founder-1")));
        expect(reply.status, `${method} ${path}`).toBe(423);
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(20);
  });

  it.each([
    ["GET", "/api/addons/catalog"],
    ["PUT", "/api/addons/catalog"],
    ["POST", "/api/auth/signout"],
    ["POST", "/api/properties/scrape"],
  ])("%s %s goes through while the preview is on", async (method, path) => {
    signedIn("founder-1");
    expect((await proxy(request(path, method, on("founder-1")))).status).not.toBe(423);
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
      expect(reply.status, `${method} ${path}`).not.toBe(423);
    }
  });

  it("covers every /api path, so the refusal always runs", async () => {
    const { config } = await import("../../proxy");
    expect(config.matcher).toContain("/api/:path*");
  });
});
