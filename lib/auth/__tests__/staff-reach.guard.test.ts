/**
 * RA-9330: ordinary screens never show staff another business's records.
 *
 * Phill, 27/12/2026: "all their data should be their own data ... So this never
 * happens again." Two things could bring it back, and each fails here:
 *   1. a shared helper answers staff with a wider filter than their own business;
 *   2. a file starts asking "is this staff?" and uses the answer to open records.
 *
 * Limits, on purpose: this reads the files that ask the question. It does not
 * follow a staff-only route into the library code it calls, and it cannot see
 * someone reading the database directly.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", async () => ({
  prisma: (await import("./helpers/fake-tenant-db")).fakePrisma,
}));

import * as tenancy from "@/lib/auth/assert-tenancy";
import { USERS, matches, seed, sessionFor } from "./helpers/fake-tenant-db";

const ROOT = process.cwd();
const RULE_FILE = "lib/auth/assert-tenancy.ts";

afterEach(() => vi.unstubAllEnvs());

describe("every shared list filter holds staff to their own business", () => {
  type Reach = { ok: boolean; data?: object };
  type Resolver = (session: unknown, intent?: string) => Promise<Reach>;
  const resolvers = Object.entries(tenancy).filter(
    ([name, value]) => /^resolve\w*Reach$/.test(name) && typeof value === "function",
  ) as unknown as [string, Resolver][];

  /** admin-a's own row, a colleague's, and one in the other business. */
  const rows = [
    { id: "own", userId: "admin-a", workspaceId: null },
    { id: "colleague", userId: "tech-a", workspaceId: null },
    { id: "other-business", userId: "admin-b", workspaceId: null },
  ];

  beforeEach(() => {
    seed({
      user: [...USERS],
      client: rows.map((r) => ({ ...r, id: `client-${r.id}` })),
    });
    vi.stubEnv("PLATFORM_SUPPORT_USER_IDS", "admin-a");
  });

  it("finds the filters it is meant to check", () => {
    expect(resolvers.map(([name]) => name)).toEqual(
      expect.arrayContaining([
        "resolveInspectionReach",
        "resolveInspectionWriteReach",
        "resolveClientReach",
        "resolveInvoiceReach",
        "resolveReportReach",
        "resolveReportFinancialReach",
        "resolveLeadReach",
        "resolveLeadWriteReach",
        "resolveOwnReach",
        "resolveTotalsReach",
      ]),
    );
  });

  /** Reaches that are one person's own work by design, so a colleague's row is outside them. */
  const OWN_ONLY = ["resolveOwnReach"];

  it.each(resolvers)("%s", async (name, resolve) => {
    const reach = await resolve(sessionFor("admin-a"), "read");
    expect(reach.ok).toBe(true);
    const reached = rows
      .map((r) => ({ ...r, clientId: `client-${r.id}` }))
      .filter((r) => matches(r, reach.data))
      .map((r) => r.id);
    expect(reached).toEqual(OWN_ONLY.includes(name) ? ["own"] : ["own", "colleague"]);
  });

  // The one owner of this rule for every filter, so no single file's check can
  // be dropped unnoticed: the staff list changes no answer, sets no staff flag
  // and logs nobody, whatever their role.
  const people = ["admin-a", "manager-a", "tech-a", "admin-b"];
  const cases = resolvers.flatMap(([name, resolve]) =>
    people.map((who) => [name, who, resolve] as const),
  );
  it.each(cases)("%s answers %s the same on or off the staff list, and logs nothing", async (_name, who, resolve) => {
    const logged = (["log", "info", "warn", "error"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {}),
    );
    try {
      for (const intent of ["read", "read-financial", "write"]) {
        const answers: string[] = [];
        for (const list of ["", "someone-else", who]) {
          vi.stubEnv("PLATFORM_SUPPORT_USER_IDS", list);
          const reach = await resolve(sessionFor(who), intent);
          expect(reach).not.toHaveProperty("platform", true);
          answers.push(JSON.stringify(reach));
        }
        expect(new Set(answers).size).toBe(1);
      }
      expect(logged.flatMap((spy) => spy.mock.calls)).toEqual([]);
    } finally {
      logged.forEach((spy) => spy.mockRestore());
    }
  });
});

/** The names that answer "is this person RestoreAssist staff?". */
const STAFF_CHECKS = [
  "PLATFORM_SUPPORT_USER_IDS",
  "isPlatformSupportOperator",
  "isAllowlistedPlatformSupportOperator",
  "verifyPlatformSupportOperator",
  "requirePlatformSupportPage",
  "platformSupportAllowlist",
];

/**
 * Every file that asks. Adding one is a decision: say here what it opens, and
 * never use the answer to widen a customer's jobs, reports, clients, invoices
 * or leads. Staff help on a customer's record goes through that customer's
 * support switch.
 */
const STAFF_FILES: Record<string, string[]> = {
  "the rule itself and its settings": [
    "lib/admin-auth.ts",
    "lib/auth/assert-tenancy.ts",
    "lib/billing/addon-preview.ts",
    "lib/env.ts",
  ],
  "staff pages": [
    "app/dashboard/admin/content-gate/page.tsx",
    "app/dashboard/admin/founding-trial/layout.tsx",
    "app/dashboard/admin/layout.tsx",
    "app/dashboard/governance/layout.tsx",
    "app/dashboard/governance/page.tsx",
    "app/dashboard/layout.tsx",
    "app/dashboard/margot/layout.tsx",
    "app/dashboard/support/layout.tsx",
    "app/dashboard/telemetry/page.tsx",
  ],
  "messages the customer sent to RestoreAssist": [
    "app/api/feedback/route.ts",
    "app/api/support/tickets/[id]/draft/route.ts",
    "app/api/support/tickets/[id]/reply/route.ts",
    "app/api/support/tickets/[id]/route.ts",
    "app/api/support/tickets/route.ts",
  ],
  "accounts, trials and billing": [
    "app/api/admin/founding-trial/cohort/route.ts",
    "app/api/admin/founding-trial/route.ts",
    "app/api/admin/impersonate/log/route.ts",
    "app/api/admin/impersonate/route.ts",
    "app/api/admin/impersonate/stop/route.ts",
    "app/api/admin/stripe-diagnostics/route.ts",
    "app/api/analytics/billing-overview/route.ts",
    "app/api/mobile/beta-signup/route.ts",
  ],
  "totals and platform health": [
    "app/api/admin/business-metrics/route.ts",
    "app/api/admin/cron-jobs/route.ts",
    "app/api/admin/cron-runs/route.ts",
    "app/api/admin/evaluation/route.ts",
    "app/api/admin/integrations/abr/ping/route.ts",
    "app/api/admin/optimize-prompts/route.ts",
    "app/api/admin/rag/ingest/route.ts",
    "app/api/admin/rag/probe/route.ts",
    "app/api/admin/rag/status/route.ts",
    "app/api/admin/restoration-insights/annual-report/route.ts",
    "app/api/admin/restoration-insights/route.ts",
    "app/api/admin/stats/route.ts",
    "app/api/admin/vectorise/route.ts",
    "app/api/analytics/activation-funnel/route.ts",
    "app/api/harness/gate-check/route.ts",
    "app/api/health/route.ts",
    "app/api/pilot/observations/route.ts",
    "app/api/pilot/readiness/route.ts",
    "app/api/progress/governance/route.ts",
    "app/api/v1/connections/status/route.ts",
  ],
  "RestoreAssist's own content, prices and shared Drive": [
    "app/api/admin/portal-content/[id]/route.ts",
    "app/api/admin/portal-content/route.ts",
    "app/api/analytics/revenue-leakage/route.ts",
    "app/api/ascora/pricing-database/route.ts",
    "app/api/claims/analyze-batch/route.ts",
    "app/api/claims/drive-folders/route.ts",
    "app/api/claims/list-files/route.ts",
    "app/api/insurer-profiles/[id]/route.ts",
    "app/api/insurer-profiles/route.ts",
    "app/api/notifications/email/route.ts",
  ],
  "Margot, the internal assistant": [
    "app/api/margot/access/route.ts",
    "app/api/margot/chat/route.ts",
    "app/api/margot/corpus/status/route.ts",
    "app/api/margot/health/route.ts",
    "app/api/margot/hermes-proxy/route.ts",
    "app/api/margot/linear/top/route.ts",
    "app/api/margot/schedules/route.ts",
    "app/api/margot/social-relevance/route.ts",
    "app/api/margot/telegram/recent/route.ts",
    "app/api/margot/voice/route.ts",
  ],
};

/** The only record reads those files may make, and why each is safe. */
const RECORD_READS: Record<string, string[]> = {
  // A count of reports, no row.
  "app/api/admin/stats/route.ts": ["report.count"],
  // The caller's own records only (ownRecords).
  "app/api/notifications/email/route.ts": ["inspection.findFirst", "invoice.findFirst"],
  // POST: the caller's own job. GET: our measurement figures, never a person or a job.
  "app/api/pilot/observations/route.ts": [
    "inspection.findFirst",
    "pilotObservation.create",
    "pilotObservation.findMany",
  ],
  // Dates of finished jobs for a cycle-time figure; no row is returned.
  "app/api/pilot/readiness/route.ts": ["inspection.findMany", "pilotObservation.findMany"],
};

const RECORD_MODELS = [
  "inspection", "report", "client", "contact", "company", "invoice", "estimate",
  "lead", "claimProgress", "evidenceItem", "inspectionPhoto", "scopeItem",
  "pilotObservation",
];

const SKIP = ["__tests__", "node_modules", "dist", "build", "out", "coverage"];
function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      return SKIP.includes(entry.name) || entry.name.startsWith(".") ? [] : sourceFiles(full);
    }
    return /\.[cm]?[jt]sx?$/.test(entry.name) && !/\.(test|spec)\./.test(entry.name) ? [full] : [];
  });
}

/** Names used in code: identifiers and property names, not comments or text. */
function namesIn(text: string): Set<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) names.add(node.text);
    if (ts.isStringLiteralLike(node) && STAFF_CHECKS.includes(node.text)) names.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("f.tsx", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX));
  return names;
}

const asksIfStaff = (text: string) =>
  STAFF_CHECKS.some((name) => text.includes(name)) &&
  STAFF_CHECKS.some((name) => namesIn(text).has(name));

function recordReads(text: string): string[] {
  const calls = text.matchAll(/\)?\s*\.\s*(\w+)\s*\.\s*(find\w+|count|aggregate|groupBy|create\w*|update\w*|delete\w*|upsert)\s*\(/g);
  return [...new Set([...calls].filter((m) => RECORD_MODELS.includes(m[1])).map((m) => `${m[1]}.${m[2]}`))].sort();
}

const files = ["app", "lib", "components", "packages", "hooks"]
  .flatMap((dir) => sourceFiles(join(ROOT, dir)))
  .concat(join(ROOT, "proxy.ts"))
  .map((path) => ({ path: relative(ROOT, path), text: readFileSync(path, "utf8") }));

describe("who may ask whether a login is staff", () => {
  it("recognises the question, and ignores a comment about it", () => {
    expect(asksIfStaff("if (await isPlatformSupportOperator(id)) where = {};")).toBe(true);
    expect(asksIfStaff("const ids = process.env.PLATFORM_SUPPORT_USER_IDS;")).toBe(true);
    expect(asksIfStaff('const ids = process.env["PLATFORM_SUPPORT_USER_IDS"];')).toBe(true);
    expect(asksIfStaff("// see isPlatformSupportOperator\nexport const a = 1;")).toBe(false);
    expect(recordReads("(prisma as any).inspection.findMany({})")).toEqual(["inspection.findMany"]);
    expect(recordReads("await tx.report.update({})")).toEqual(["report.update"]);
  });

  it("only the listed files ask", () => {
    const asking = files.filter(({ text }) => asksIfStaff(text)).map(({ path }) => path);
    const listed = Object.values(STAFF_FILES).flat();
    expect(asking.filter((path) => !listed.includes(path))).toEqual([]);
    expect(listed.filter((path) => !asking.includes(path))).toEqual([]);
  });

  it("none of them reads customer records beyond the declared ones", () => {
    const found = Object.fromEntries(
      Object.values(STAFF_FILES)
        .flat()
        .filter((path) => path !== RULE_FILE)
        .map((path) => [path, recordReads(files.find((f) => f.path === path)?.text ?? "")] as const)
        .filter(([, reads]) => reads.length > 0),
    );
    expect(found).toEqual(RECORD_READS);
  });

  it("the sharing rule defines the staff checks and never uses one", () => {
    const source = ts.createSourceFile(
      RULE_FILE,
      readFileSync(join(ROOT, RULE_FILE), "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const users = source.statements
      .filter((statement) => STAFF_CHECKS.some((name) => namesIn(statement.getText()).has(name)))
      .map((s) => (ts.isFunctionDeclaration(s) ? s.name?.text : "not a function"));
    expect(users).toEqual([
      "isPlatformSupportOperator",
      "platformSupportAllowlist",
      "isAllowlistedPlatformSupportOperator",
    ]);
  });
});
