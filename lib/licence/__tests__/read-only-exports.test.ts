/**
 * Founder ruling 17/12/2026: an unpaid licence gets 14 days' grace, then the
 * copy is read-only, and export is always allowed. An export that answers a
 * POST looks like a write to the proxy, so each one has to be on the allow-list
 * in lib/licence/licence.ts.
 *
 * This test walks every route file. A non-GET handler that could answer a file
 * must be allowed, or be listed in NOT_AN_EXPORT with the reason. A new export
 * that is neither fails here instead of failing for a client who cannot get
 * their own data out.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { isAllowedWhenReadOnly, READ_ONLY_ALLOWED_CRONS, resetLicenceCache } from "../licence";
import { licenceReadOnlyResponse } from "../proxy-gate";

const APP = join(process.cwd(), "app");

/** Could answer a file but is new work, an import or not a file. Keyed "METHOD /api/path". */
const NOT_AN_EXPORT: Record<string, string> = {
  "POST /api/claims/analyze-batch": "import: reads claim PDFs with AI and saves the results",
  "POST /api/claims/drive-folders": "import: browses Google Drive to choose claim PDFs",
  "POST /api/claims/list-files": "import: lists the Google Drive PDFs to bring in",
  "POST /api/elevenlabs/sfx": "new work: pays for a generated sound",
  "POST /api/elevenlabs/voice": "new work: pays for generated speech",
  "POST /api/inspections/[id]/evidence/batch": "new work: uploads evidence",
  "POST /api/inspections/[id]/generate-scope": "new work: AI writes a scope and saves it",
  "POST /api/inspections/[id]/sketches/underlay": "new work: uploads a floor-plan underlay",
  "DELETE /api/inspections/[id]/sketches/underlay": "a delete",
  "DELETE /api/leads/[id]": "a delete; the bare response is an empty 204",
  "PATCH /api/leads/[id]": "an edit; the bare response belongs to the DELETE beside it",
  "POST /api/live-teacher/turn": "new work: a paid AI conversation turn",
  "POST /api/margot/voice": "new work: a paid AI voice reply",
  "POST /api/mcp": "public product answers for AI assistants; no sign-in and no client records",
  "POST /api/properties/scrape": "import: fetches a listing floor plan",
  "POST /api/pulse/unsubscribe": "a homeowner opting out; answers a web page, not a file",
  "POST /api/reports/parse-pdf": "import: reads an uploaded PDF",
  "POST /api/reports/upload": "import: creates a report from an uploaded PDF",
  "POST /api/self-host/beacon": "RestoreAssist's side only; the bare response is an empty 204",
  "POST /api/test/sketch-pdf-embed": "test helper, never reached by a client",
  "POST /api/trial-feedback": "feedback on RestoreAssist's own trial; answers a redirect, not a file",
};

const WRITE_METHODS = ["POST", "PUT", "PATCH", "DELETE"];
const FILE_REPLY =
  /Content-Disposition|application\/(pdf|zip|octet-stream)|spreadsheetml|text\/(csv|markdown|html)|new (Next)?Response\(/;
const EXPORT_NAME = /export|download|pdf|excel|print|csv|zip|archive|backup|-pack$/;

interface Handler {
  key: string;
  method: string;
  path: string;
  source: string;
}

function routeFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "__tests__" ? [] : routeFiles(full);
    return /^route\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

const handlers: Handler[] = routeFiles(join(APP, "api")).flatMap((file) => {
  const source = readFileSync(file, "utf8");
  const path = `/${relative(APP, file).split(sep).slice(0, -1).join("/")}`;
  return WRITE_METHODS.filter((method) =>
    new RegExp(
      `export\\s+(async\\s+function|function|const)\\s+${method}\\b|export\\s*\\{[^}]*\\b${method}\\b`,
    ).test(source),
  ).map((method) => ({ key: `${method} ${path}`, method, path, source }));
});

/** A real request path for a route pattern. */
const concrete = (path: string) => path.replace(/\[[^\]]+\]/g, "cmabc123");
const allowed = (h: { method: string; path: string }) =>
  isAllowedWhenReadOnly(h.method, concrete(h.path));
const candidates = handlers.filter((h) => FILE_REPLY.test(h.source) || EXPORT_NAME.test(h.path));

/** Every export that answers a POST today. */
const EXPORTS = [
  "POST /api/analytics/export",
  "POST /api/inspections/[id]/dispute-pack",
  "POST /api/inspections/[id]/sketches/pdf",
  "POST /api/inspections/[id]/sketches/scope-export",
  "POST /api/inspections/[id]/sketches/scope-narrative",
  "POST /api/reports/[id]/generate-detailed",
  "POST /api/reports/bulk-export-excel",
  "POST /api/reports/bulk-export-excel-list",
  "POST /api/reports/bulk-export-zip",
];

describe("read-only mode never blocks an export", () => {
  it("finds the route files (a walk that found nothing would pass everything)", () => {
    expect(handlers.length).toBeGreaterThan(200);
    const found = new Set(candidates.map((h) => h.key));
    for (const key of EXPORTS) expect(found, key).toContain(key);
  });

  it.each(EXPORTS)("allows %s", (key) => {
    const [method, path] = key.split(" ");
    expect(isAllowedWhenReadOnly(method, concrete(path))).toBe(true);
  });

  it("every non-GET handler that could answer a file is allowed or has a reason", () => {
    const missed = candidates
      .filter((h) => !allowed(h) && !(h.key in NOT_AN_EXPORT))
      .map((h) => h.key);
    expect(
      missed,
      "add an export to READ_ONLY_ALLOWED_ROUTES in lib/licence/licence.ts, or give the reason it is not one in NOT_AN_EXPORT",
    ).toEqual([]);
  });

  it("every exclusion names a real handler that is still refused", () => {
    const byKey = new Map(handlers.map((h) => [h.key, h]));
    for (const key of Object.keys(NOT_AN_EXPORT)) {
      const handler = byKey.get(key);
      expect(handler, `${key} no longer exists`).toBeDefined();
      expect(allowed(handler!), `${key} is excluded but allowed`).toBe(false);
    }
  });

  it("an allowed export writes nothing to the database", () => {
    for (const h of handlers.filter((x) => EXPORTS.includes(x.key))) {
      expect(h.source, h.key).not.toMatch(
        /\b(prisma|tx|db)(\s+as\s+any\))?\s*\.\w+\s*\.(create|update|upsert|delete)(Many)?\(/,
      );
    }
  });
});

describe("scheduled jobs in read-only mode", () => {
  /** Jobs that bring in, send or make something: refused once the licence has ended. */
  const REFUSED = [
    "advance-workflows", "backfill-progress", "board-meeting", "brand-ambassador", "cron-watchdog",
    "dead-letter-review", "design-system-onboarding", "dr-nrpg-liveness",
    "founding-trial", "founding-trial-owed", "ingest-standards",
    "override-governance", "pricing-setup-reminders", "process-emails", "provision-tenant-db",
    "pulse-digest", "reconcile-stripe", "retry-failed-webhooks", "scout", "sync-ascora-historical",
    "sync-ascora-labour", "sync-invoices", "sync-qbo-myob-payments", "sync-xero-payments",
    "trial-reminders", "winback",
  ];

  it("every job is either housekeeping or refused, and none is in both lists", () => {
    const jobs = routeFiles(join(APP, "api", "cron")).map((f) =>
      relative(join(APP, "api", "cron"), f).split(sep).slice(0, -1).join("/"),
    );
    expect([...READ_ONLY_ALLOWED_CRONS, ...REFUSED].sort()).toEqual(jobs.sort());
  });

  it("the gate answers as listed, whatever the method", () => {
    for (const method of ["GET", "POST"]) {
      for (const job of REFUSED) expect(isAllowedWhenReadOnly(method, `/api/cron/${job}`), job).toBe(false);
      for (const job of READ_ONLY_ALLOWED_CRONS) {
        expect(isAllowedWhenReadOnly(method, `/api/cron/${job}`), job).toBe(true);
      }
    }
  });
});

describe("an export is never refused for want of a plan", () => {
  const all = routeFiles(join(APP, "api")).map((file) => ({
    path: `/${relative(APP, file).split(sep).slice(0, -1).join("/")}`,
    source: readFileSync(file, "utf8"),
  }));
  /** Takes a file, but the request itself is new work. */
  const NEW_WORK = new Set([
    "/api/claims/analyze-batch",
    "/api/elevenlabs/sfx",
    "/api/elevenlabs/voice",
    "/api/reports/upload",
    "/api/reports/parse-pdf",
    "/api/live-teacher/turn",
    "/api/margot/voice",
    "/api/inspections/[id]/generate-scope",
  ]);
  const gated = /\b(hasActiveSubscription|requireActiveSubscription|isEffectivePlanCurrent|requirePaidBasePlan)\(/;

  it("every route that answers a file uses mayExport, or no plan check", () => {
    const files = all.filter((r) => FILE_REPLY.test(r.source) || EXPORT_NAME.test(r.path));
    expect(files.length).toBeGreaterThan(20);
    const wrong = files.filter((r) => gated.test(r.source) && !NEW_WORK.has(r.path)).map((r) => r.path);
    expect(wrong, "call mayExport (lib/billing/subscription-gate.ts) instead").toEqual([]);
  });

  it("the three plan-checked exports call it", () => {
    for (const path of [
      "/api/reports/[id]/download",
      "/api/reports/[id]/generate-forensic-pdf",
      "/api/reports/bulk-export-zip",
    ]) {
      expect(all.find((r) => r.path === path)?.source, path).toContain("await mayExport(");
    }
  });
});

describe("read-only mode lets the verified Stripe webhooks through", () => {
  const WEBHOOKS = ["/api/webhooks/stripe", "/api/webhooks/stripe-connect"];

  it.each(WEBHOOKS)("allows POST %s, which checks Stripe's signature itself", (path) => {
    expect(isAllowedWhenReadOnly("POST", path)).toBe(true);
    const source = handlers.find((h) => h.key === `POST ${path}`)?.source ?? "";
    expect(source).toContain("stripe.webhooks.constructEvent(");
  });

  it("opens no other webhook, and no path beside or below these two", () => {
    for (const h of handlers.filter((x) => x.path.startsWith("/api/webhooks/"))) {
      expect(allowed(h), h.key).toBe(WEBHOOKS.includes(h.path));
    }
    for (const path of ["/api/webhooks/stripe/x", "/api/webhooks/stripe-other", "/x/api/webhooks/stripe"]) {
      expect(isAllowedWhenReadOnly("POST", path), path).toBe(false);
    }
    expect(isAllowedWhenReadOnly("DELETE", "/api/webhooks/stripe")).toBe(false);
  });
});

describe("the allow-list stays narrow", () => {
  beforeEach(() => resetLicenceCache());

  it("refuses the writes beside each export", () => {
    for (const [method, path] of [
      ["POST", "/api/inspections"],
      ["PATCH", "/api/inspections/cmabc123"],
      ["POST", "/api/inspections/cmabc123/sketches"],
      ["POST", "/api/inspections/cmabc123/handover"],
      ["DELETE", "/api/inspections/cmabc123/dispute-pack"],
      ["PUT", "/api/reports/cmabc123"],
      ["POST", "/api/reports/bulk-delete"],
      ["POST", "/api/reports/bulk-export-excel/extra"],
      ["POST", "/api/reports/a/b/generate-detailed"],
    ]) {
      expect(isAllowedWhenReadOnly(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("holds at the proxy on an unlicensed self-hosted copy", () => {
    const unpaid = { selfHosted: "true", licence: undefined };
    const status = (path: string) => {
      resetLicenceCache();
      return licenceReadOnlyResponse("POST", path, unpaid)?.status ?? null;
    };
    expect(status("/api/reports/bulk-export-excel")).toBeNull();
    expect(status("/api/inspections/cmabc123/sketches/pdf")).toBeNull();
    expect(status("/api/webhooks/stripe-connect")).toBeNull();
    expect(status("/api/inspections")).toBe(403);
  });
});
