/**
 * An ended licence leaves a client's own copy readable and stops new work
 * (founder ruling 17/12/2026). A GET is normally a read, with two ways to be wrong:
 *   1. it saves something, so new work slips through;
 *   2. it asks for a plan, so saved records are locked away.
 *
 * Part 1 follows every GET handler through the functions it names and fails on
 * a save, a use of an AI key, or an import written inside a function, that is
 * neither refused nor given a reason here. It follows named imports. It does
 * not see plain web requests.
 */
import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { NextRequest } from "next/server";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  prisma: {
    user: { findUnique: vi.fn(), create: vi.fn() },
    formTemplate: { findMany: vi.fn(), findFirst: vi.fn(), create: vi.fn() },
    externalClient: { findMany: vi.fn(), count: vi.fn() },
    externalJob: { findMany: vi.fn(), count: vi.fn() },
    xeroSyncStatus: { findMany: vi.fn() },
    securityEvent: { findFirst: vi.fn() },
    userInvite: { findFirst: vi.fn() },
    report: { findUnique: vi.fn(), findMany: vi.fn(async () => []) },
    client: { findMany: vi.fn(async () => []) },
  },
  stripeCustomer: vi.fn(),
  aiKey: vi.fn(),
  standards: vi.fn(),
  forensicPdf: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: h.prisma }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/stripe", () => ({ stripe: { customers: { create: h.stripeCustomer } } }));
vi.mock("next-auth", () => ({
  getServerSession: vi.fn(async () => ({ user: { id: "owner_1", email: "owner@example.com" } })),
}));
vi.mock("@/lib/auth/get-api-session", () => ({
  getApiSession: vi.fn(async () => ({ user: { id: "owner_1", email: "owner@example.com" } })),
}));
vi.mock("@/lib/form-templates/can-manage", () => ({ canManageFormTemplates: vi.fn(async () => true) }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: vi.fn(async () => null) }));
vi.mock("@/lib/ai/resolve-workspace-ai-key", () => {
  class NoWorkspaceKeyError extends Error {}
  return { NoWorkspaceKeyError, resolveWorkspaceAiKey: h.aiKey };
});
vi.mock("@/lib/standards-retrieval", () => ({
  retrieveRelevantStandards: h.standards,
  buildStandardsContextPrompt: () => "standards",
}));
vi.mock("@/lib/generate-forensic-report-pdf", () => ({ generateForensicReportPDF: h.forensicPdf }));
vi.mock("@/lib/services/integrations/select-oauth", () => ({
  selectOAuthIntegration: vi.fn(async () => ({ ok: true, data: { id: "int_1" } })),
}));

import { GET as listClients } from "@/app/api/integrations/oauth/[provider]/clients/route";
import { GET as listJobs } from "@/app/api/integrations/oauth/[provider]/jobs/route";
import { GET as syncStatus } from "@/app/api/integrations/xero/sync-status/route";
import { GET as formTemplates } from "@/app/api/form-templates/route";
import { GET as profile } from "@/app/api/user/profile/route";
import { GET as forensicPdf } from "@/app/api/reports/[id]/generate-forensic-pdf/route";
import { NoWorkspaceKeyError } from "@/lib/ai/resolve-workspace-ai-key";
import {
  isAllowedWhenReadOnly,
  LICENCE_PREFIX,
  READ_ONLY_REFUSED_READS,
  resetLicenceCache,
  setLicenceStatusOptionsForTest,
} from "../licence";
import { licenceReadOnlyResponse } from "../proxy-gate";

const ROOT = process.cwd();

// ── 1. Saves a GET can reach ────────────────────────────────────────────────

const SAVE = /^(create|createMany|createManyAndReturn|update|updateMany|updateManyAndReturn|upsert|delete|deleteMany)$/;
const AI_KEY = /^(resolveWorkspaceAiKey|resolveAgentAiKey|resolveOwnEmbeddingKey|resolveWorkspaceElevenLabsKey|getAnthropicApiKey)$/;

interface Source {
  named: Map<string, ts.Node>;
  imports: Map<string, [file: string, name: string]>;
  stars: string[];
}
const sources = new Map<string, Source>();

function moduleFile(from: string, spec: string): string | null {
  const base = spec.startsWith("@/")
    ? join(ROOT, spec.slice(2))
    : spec.startsWith(".")
      ? resolve(dirname(from), spec)
      : null;
  if (!base) return null;
  const options = [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")];
  return options.find((f) => existsSync(f) && statSync(f).isFile()) ?? null;
}

function parse(file: string, text: string): Source {
  const out: Source = { named: new Map(), imports: new Map(), stars: [] };
  for (const s of ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true).statements) {
    if ((ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s)) && s.name) out.named.set(s.name.text, s);
    if (ts.isVariableStatement(s)) {
      for (const d of s.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.initializer) out.named.set(d.name.text, d.initializer);
      }
    }
    if (!ts.isImportDeclaration(s) && !ts.isExportDeclaration(s)) continue;
    if (!s.moduleSpecifier || !ts.isStringLiteral(s.moduleSpecifier)) continue;
    const target = moduleFile(file, s.moduleSpecifier.text);
    if (!target) continue;
    const list = ts.isImportDeclaration(s) ? s.importClause?.namedBindings : s.exportClause;
    if (list && (ts.isNamedImports(list) || ts.isNamedExports(list))) {
      for (const e of list.elements) out.imports.set(e.name.text, [target, (e.propertyName ?? e.name).text]);
    } else if (ts.isExportDeclaration(s)) out.stars.push(target);
  }
  return out;
}

function source(file: string): Source {
  const known = sources.get(file) ?? parse(file, readFileSync(file, "utf8"));
  sources.set(file, known);
  return known;
}

/**
 * Every save reachable from one function, as "file#function". A use of an AI
 * key is "file#function uses AI", and an import this search cannot follow is
 * "file#function imports <module>".
 */
function savesFrom(file: string, name: string): Set<string> {
  const saves = new Set<string>();
  const seen = new Set<string>();
  const queue: [string, string][] = [[file, name]];
  for (let next = queue.pop(); next; next = queue.pop()) {
    const [f, n] = next;
    const key = `${relative(ROOT, f).split(sep).join("/")}#${n}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const src = source(f);
    const node = src.named.get(n);
    if (!node) {
      const via = src.imports.get(n);
      if (via) queue.push(via);
      else for (const star of src.stars) queue.push([star, n]);
      continue;
    }
    const visit = (x: ts.Node): void => {
      if (
        ts.isCallExpression(x) &&
        ts.isPropertyAccessExpression(x.expression) &&
        SAVE.test(x.expression.name.text) &&
        ts.isPropertyAccessExpression(x.expression.expression)
      ) saves.add(key);
      if (ts.isCallExpression(x) && ts.isIdentifier(x.expression) && AI_KEY.test(x.expression.text)) {
        saves.add(`${key} uses AI`);
      }
      if (ts.isCallExpression(x) && x.expression.kind === ts.SyntaxKind.ImportKeyword) {
        saves.add(`${key} imports ${x.arguments[0]?.getText().slice(1, -1)}`);
      }
      if (ts.isIdentifier(x) && !(ts.isPropertyAccessExpression(x.parent) && x.parent.name === x)) {
        const via = src.imports.get(x.text);
        if (via) queue.push(via);
        else if (src.named.has(x.text)) queue.push([f, x.text]);
      }
      ts.forEachChild(x, visit);
    };
    visit(node);
  }
  return saves;
}

function routeFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name);
    if (e.isDirectory()) return e.name === "__tests__" ? [] : routeFiles(full);
    return /^route\.tsx?$/.test(e.name) ? [full] : [];
  });
}

const RECORD = "records that something was opened, signed in to, limited or has expired; adds no work";
const COPY = "keeps the address of the file it has just exported; adds no work";
const SETUP = "gives the signed-in owner the workspace the dashboard needs to open at all";
const STATUS = "copies a state the other service already holds, or marks a connection as broken";
const STAFF = "RestoreAssist's own tooling, not used on a client's copy";
const SKIPPED = "skipped by the function itself once the licence has ended (tested below)";
const TESTED = "only tests a connection that already exists, which may renew its sign-in";
const PLAN = "needs a current plan, which an ended licence does not give";
const PICTURE = "loads a picture-resizing library; changes nothing stored";

const ANALYTICS_GETS = "the page calls only the analytics get functions; the save is in trackSessionCompletion";
const SYNC_ONLY = "the setup check only tests the connection; the save is in the client's sync functions";

/** Why a save a GET can reach is not new work. Keyed by the function that saves. */
const REASONS: Record<string, string> = {
  "app/api/admin/publish/google-play/route.ts#GET": STAFF,
  "app/api/admin/rag/probe/route.ts#GET imports @/lib/rag/retrieve": STAFF,
  "app/api/analytics/narrative/route.ts#GET uses AI": PLAN,
  "app/api/auth/handoff/initiate/route.ts#GET": RECORD,
  "app/api/billing/connect/return/route.ts#GET": STATUS,
  "app/api/form-templates/route.ts#GET": SKIPPED,
  "app/api/inspections/[id]/report/route.ts#shrinkForPdf imports sharp": PICTURE,
  "app/api/inspections/[id]/similar-jobs/route.ts#GET uses AI": PLAN,
  "app/api/invoices/[id]/pdf/route.ts#GET": COPY,
  "app/api/invoices/public/[token]/route.ts#GET": RECORD,
  "app/api/reports/[id]/export-excel/route.ts#GET": COPY,
  "app/api/reports/[id]/generate-forensic-pdf/route.ts#GET imports @/lib/standards-retrieval": SKIPPED,
  "app/api/reports/[id]/generate-forensic-pdf/route.ts#GET uses AI": SKIPPED,
  "app/api/subscription/route.ts#GET": STATUS,
  "app/api/user/profile/route.ts#GET": SKIPPED,
  "lib/agents/registry.ts#syncToDatabase": "lists the built-in assistants the app ships with",
  "lib/analytics/track.ts#track": RECORD,
  "lib/auth.ts#authOptions": RECORD,
  "lib/auth.ts#encryptingPrismaAdapter": RECORD,
  "lib/billing/fulfill-recurring-addon.ts#writeAddonEntitlement": STATUS,
  "lib/billing/stripe-connect.ts#syncConnectAccountStatus": STATUS,
  "lib/connections/status.ts#defaultDatabaseProbe imports @/lib/prisma": "only checks that the database answers",
  "lib/analytics/first-event.ts#saveFirstEvent": ANALYTICS_GETS,
  "lib/interview/complete-interview.ts#completeInterview": ANALYTICS_GETS,
  "lib/interview/complete-interview.ts#lockInterview": ANALYTICS_GETS,
  "lib/integrations/myob/client.ts#MYOBClient": TESTED,
  "lib/integrations/oauth-handler.ts#disconnectIntegration": TESTED,
  "lib/integrations/oauth-handler.ts#logSync": TESTED,
  "lib/integrations/oauth-handler.ts#markIntegrationError": STATUS,
  "lib/integrations/oauth-handler.ts#storeTokens": TESTED,
  "lib/integrations/quickbooks/client.ts#QuickBooksClient": TESTED,
  "lib/integrations/save-synced.ts#renameWaitingReports": SYNC_ONLY,
  "lib/integrations/save-synced.ts#saveSyncedClient": SYNC_ONLY,
  "lib/integrations/save-synced.ts#saveSyncedJob": SYNC_ONLY,
  "lib/integrations/xero/client.ts#XeroClient": TESTED,
  "lib/organization/ensure-owner-organization.ts#ensureOwnerOrganization": SETUP,
  "lib/portal/invitation-transitions.ts#markInvitationExpired": RECORD,
  "lib/portal/lookup-portal-account.ts#lookupPortalAccount": RECORD,
  "lib/rate-limiter.ts#rateLimitDurable": RECORD,
  "lib/report-limits.ts#getUserReportLimits": "starts the next month's count; no limit applies on a licence",
  "lib/report-share/access.ts#lookupReportShareAccess": RECORD,
  "lib/security-audit.ts#logSecurityEvent": RECORD,
  "lib/services/ai/anthropic-gateway.ts#callAnthropic": PLAN,
  "lib/services/ai/anthropic-gateway.ts#callAnthropic uses AI": PLAN,
  "lib/services/xero/binding.ts#updateXeroBinding": STATUS,
  "lib/storage/compression.ts#compressImage imports sharp": PICTURE,
  "lib/trial-handling.ts#checkAndUpdateTrialStatus": "ends a trial; never starts one",
  "lib/workspace/provider-connections.ts#validateProviderKey": STATUS,
  "lib/workspace/provision.ts#ensureOwnerMembership": SETUP,
  "lib/workspace/provision.ts#ensureWorkspaceForUser": SETUP,
  "lib/workspace/provision.ts#provisionWorkspace": SETUP,
};

const gets = routeFiles(join(ROOT, "app", "api"))
  .filter((f) => !f.includes(`${sep}api${sep}cron${sep}`)) // jobs: read-only-exports.test.ts
  .filter((f) => source(f).named.has("GET") || source(f).imports.has("GET"))
  .map((f) => ({
    path: `/${relative(join(ROOT, "app"), f).split(sep).slice(0, -1).join("/")}`,
    saves: savesFrom(f, "GET"),
  }));
const request = (path: string) => path.replace(/\[[^\]]+\]/g, "cmabc123");
const open = gets.filter((g) => isAllowedWhenReadOnly("GET", request(g.path)));

describe("a page read that saves something", () => {
  it("is refused, or has a reason", () => {
    expect(gets.length).toBeGreaterThan(300);
    const unexplained = open.flatMap((g) =>
      [...g.saves].filter((s) => !(s in REASONS)).map((s) => `${g.path} saves in ${s}`),
    );
    expect(
      unexplained,
      "refuse it in READ_ONLY_REFUSED_READS (lib/licence/licence.ts), skip the save when the licence has ended, or say why it is not new work",
    ).toEqual([]);
  });

  it("every reason still names a save that an open read reaches", () => {
    const reached = new Set(open.flatMap((g) => [...g.saves]));
    expect(Object.keys(REASONS).filter((s) => !reached.has(s))).toEqual([]);
  });

  it("the search finds a save inside the handler and one two files away", () => {
    const saves = (path: string) => gets.find((g) => g.path === path)?.saves;
    expect(saves("/api/oauth/google-drive/start")).toContain("app/api/oauth/google-drive/start/route.ts#GET");
    expect(saves("/api/workspace/status")).toContain("lib/workspace/provision.ts#provisionWorkspace");
  });
});

describe("starting or finishing a new connection", () => {
  it("is refused in read-only mode, and each entry is a real route", () => {
    const paths = new Set(gets.map((g) => g.path));
    expect([...READ_ONLY_REFUSED_READS].sort()).toEqual([
      "/api/integrations/oauth/[provider]/callback",
      "/api/oauth/google-drive/callback",
      "/api/oauth/google-drive/start",
      "/api/oauth/microsoft-onedrive/callback",
      "/api/oauth/microsoft-onedrive/start",
    ]);
    for (const path of READ_ONLY_REFUSED_READS) {
      expect(paths, path).toContain(path);
      for (const method of ["GET", "HEAD"]) {
        expect(isAllowedWhenReadOnly(method, request(path)), `${method} ${path}`).toBe(false);
        expect(isAllowedWhenReadOnly(method, `${request(path)}/`), `${method} ${path}/`).toBe(false);
      }
    }
  });

  it("leaves the pages beside it open", () => {
    for (const path of ["/api/oauth/google-drive/status", "/api/oauth/microsoft-onedrive/status", "/api/integrations"]) {
      expect(isAllowedWhenReadOnly("GET", path), path).toBe(true);
    }
  });

  it("holds at the proxy, only on an own server whose licence has ended", () => {
    const start = "/api/oauth/google-drive/start";
    resetLicenceCache();
    expect(licenceReadOnlyResponse("GET", start, { selfHosted: "true", licence: undefined })?.status).toBe(403);
    resetLicenceCache();
    expect(licenceReadOnlyResponse("GET", start, { selfHosted: undefined })).toBeNull();
  });
});

describe("buying a plan or an add-on", () => {
  const BUYING = ["/api/addons/checkout", "/api/checkout-lifetime", "/api/create-checkout-session", "/api/reactivate-subscription"];

  it("is refused on an own server, whose plan is the licence, paid up or not", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519"); // thrown away after the run
    const body = Buffer.from(
      JSON.stringify({ licenceId: "lic_1", businessName: "Example", seats: 3, expiresAt: "2099-01-01T00:00:00.000Z", plan: "standard" }),
    ).toString("base64url");
    const signed = `${LICENCE_PREFIX}.${body}`;
    const paid = `${signed}.${sign(null, Buffer.from(signed), privateKey).toString("base64url")}`;
    for (const licence of [undefined, paid]) {
      const own = { selfHosted: "true", licence, publicKey };
      for (const path of BUYING) {
        resetLicenceCache();
        const res = licenceReadOnlyResponse("POST", path, own);
        expect(res?.status, path).toBe(403);
        expect((await res!.json()).error.code, path).toBe("PLAN_ON_LICENCE");
      }
      resetLicenceCache();
      expect(licenceReadOnlyResponse("POST", "/api/inspections", own)?.status ?? null).toBe(licence ? null : 403);
    }
  });

  it("is untouched on the shared deployment", () => {
    for (const path of BUYING) {
      resetLicenceCache();
      expect(licenceReadOnlyResponse("POST", path, { selfHosted: undefined }), path).toBeNull();
    }
  });
});

// ── 2. Saved records stay open ──────────────────────────────────────────────

const params = { params: Promise.resolve({ provider: "xero" }) };
const get = (path: string) => new NextRequest(`http://localhost${path}`);
const ended = () => setLicenceStatusOptionsForTest({ selfHosted: "true", licence: "" });
const shared = () => setLicenceStatusOptionsForTest({ selfHosted: undefined });

beforeEach(() => {
  vi.clearAllMocks();
  resetLicenceCache();
  h.prisma.user.findUnique.mockResolvedValue({
    id: "owner_1", role: "ADMIN", organization: null, subscriptionStatus: "CANCELED", subscriptionPlan: null,
    subscriptionEndsAt: null, trialEndsAt: null, lifetimeAccess: false,
  });
  h.prisma.formTemplate.findMany.mockResolvedValue([]);
  h.prisma.formTemplate.findFirst.mockResolvedValue(null);
  for (const model of [h.prisma.externalClient, h.prisma.externalJob]) {
    model.findMany.mockResolvedValue([{ id: "row_1" }]);
    model.count.mockResolvedValue(1);
  }
  h.prisma.xeroSyncStatus.findMany.mockResolvedValue([]);
  h.prisma.securityEvent.findFirst.mockResolvedValue(null);
  h.prisma.userInvite.findFirst.mockResolvedValue(null);
});
afterEach(() => setLicenceStatusOptionsForTest(null));

describe("records already brought in", () => {
  const reads: [string, () => Promise<Response>][] = [
    ["clients", () => listClients(get("/api/integrations/oauth/xero/clients"), params)],
    ["jobs", () => listJobs(get("/api/integrations/oauth/xero/jobs"), params)],
    ["sync status", () => syncStatus(get("/api/integrations/xero/sync-status"))],
  ];

  it.each(reads)("%s open after the licence has ended", async (_name, read) => {
    ended();
    expect((await read()).status).toBe(200);
  });

  it.each(reads)("%s still need a plan on the shared deployment", async (_name, read) => {
    shared();
    expect([402, 403]).toContain((await read()).status);
  });
});

describe("the forensic PDF", () => {
  const open = () =>
    forensicPdf(get("/api/reports/rep_1/generate-forensic-pdf"), { params: Promise.resolve({ id: "rep_1" }) });

  beforeEach(() => {
    h.prisma.report.findUnique.mockResolvedValue({ id: "rep_1", userId: "owner_1", hazardType: "Water", inspection: null });
    h.forensicPdf.mockResolvedValue(new Uint8Array([1]));
    h.standards.mockResolvedValue([]);
    h.aiKey.mockResolvedValue({ apiKey: "test-only" });
  });

  it("opens from saved data, with no AI and no AI key, once the licence has ended", async () => {
    ended();
    h.aiKey.mockRejectedValue(new (NoWorkspaceKeyError as unknown as new (m: string) => Error)("no key"));
    expect((await open()).status).toBe(200);
    expect(h.aiKey).not.toHaveBeenCalled();
    expect(h.standards).not.toHaveBeenCalled();
    expect(h.forensicPdf).toHaveBeenCalledTimes(1);
  });

  it("still looks up the standards on the shared deployment", async () => {
    shared();
    h.prisma.user.findUnique.mockResolvedValue({
      id: "owner_1", role: "ADMIN", organization: null, subscriptionStatus: "ACTIVE", subscriptionPlan: "Monthly Plan",
      subscriptionEndsAt: null, trialEndsAt: null, lifetimeAccess: true,
    });
    expect((await open()).status).toBe(200);
    expect(h.standards).toHaveBeenCalledTimes(1);
  });
});

describe("a read that would also save", () => {
  it("lists form templates without adding the defaults once the licence has ended", async () => {
    ended();
    expect((await formTemplates(get("/api/form-templates"))).status).toBe(200);
    expect(h.prisma.formTemplate.create).not.toHaveBeenCalled();
  });

  it("still adds the defaults on the shared deployment", async () => {
    shared();
    await formTemplates(get("/api/form-templates"));
    expect(h.prisma.formTemplate.create).toHaveBeenCalled();
  });

  it("creates no account, trial or Stripe customer once the licence has ended", async () => {
    ended();
    h.prisma.user.findUnique.mockResolvedValue(null);
    expect((await profile(get("/api/user/profile"))).status).toBe(403);
    expect(h.prisma.user.create).not.toHaveBeenCalled();
    expect(h.stripeCustomer).not.toHaveBeenCalled();
  });
});
