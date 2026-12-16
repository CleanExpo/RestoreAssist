/**
 * Route tenant-isolation inventory (Group 1, route safety).
 *
 * One generated, checkable record of every `app/api` route handler: how it
 * proves who is calling, and whether the data it touches is confined to the
 * caller's own business (D-023, `lib/auth/assert-tenancy.ts`).
 *
 * The record is GENERATED. `docs/security/route-tenancy-inventory.json` is this
 * module's output, and the guard test regenerates it and compares it byte for
 * byte, so a hand edit or a stale file fails. A route with no classification
 * cannot exist: every route file is listed, and a route the scan cannot place
 * lands in `needs-review`, which the guard refuses.
 *
 * Classes (first match wins):
 *   auth-framework  /api/auth/*: the sign-in machinery itself.
 *   cron-secret     /api/cron/*: bearer CRON_SECRET, no session.
 *   webhook         /api/webhooks/*: provider signature, no session.
 *   internal-bearer /api/internal/*: dedicated bearer secret, no session.
 *   public-token    deliberate public or capability-token route (the owner of
 *                   that list is scripts/lib/audit-api-routes.ts).
 *   test-helper     /api/test/* behind the ALLOW_TEST_HELPERS gate.
 *   admin           verifyAdminFromDb: platform administrators, cross-tenant by design.
 *   reach-helper    calls an owner of D-023 reach (assert-tenancy helpers).
 *   scoped          every Prisma call on a tenant model carries an own/org filter.
 *   no-data         authenticated, no direct data access (delegates to lib/).
 *   reviewed        a person read the route and recorded the verdict, pinned to
 *                   the exact bytes read (docs/security/route-tenancy-reviews.json).
 *   needs-review    authenticated, touches tenant data, no scope evidence. THE GAP
 *                   CLASS: the guard fails while any route is here.
 *   no-gate         not exempt and not authenticated. Also a failure.
 *
 * NAMED LIMITS (the record is a floor, not proof):
 *   1. Evidence is textual. `scoped` means each Prisma call names an owner or
 *      organisation key (or a reach filter) in its arguments; it does not prove
 *      the key is the caller's. `reach-helper` means a helper is called, not
 *      that it runs before every write.
 *   2. Data access inside lib/ is not followed. A route that only calls lib/ is
 *      `no-data`: the lib function owns the scope, and is reviewed with its owner.
 *   3. Raw SQL is reported as `raw-sql` and always needs a person.
 *   4. Authentication itself is audited by scripts/audit-api-routes.ts; this
 *      record reuses its gate decision rather than making a second one.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import {
  EXEMPT_ROUTE_PREFIXES,
  hasTestHelperEnvGuard,
  isGated,
  isPrefixMatch,
  isPublicTokenRoute,
} from "./audit-api-routes";
import { stripComments } from "./strip-comments";

export type RouteClass =
  | "auth-framework"
  | "cron-secret"
  | "webhook"
  | "internal-bearer"
  | "public-token"
  | "test-helper"
  | "admin"
  | "reach-helper"
  | "scoped"
  | "no-data"
  | "reviewed"
  | "needs-review"
  | "no-gate";

export const FAILING_CLASSES: readonly RouteClass[] = ["needs-review", "no-gate"];

export type ReviewVerdict =
  /** Read by a person: every data access is confined to the caller's business. */
  | "confined"
  /** Read by a person: the data is not tenant-owned (platform, reference or per-user secret). */
  | "not-tenant-data"
  /** Read by a person: scoped to the single user, which is stricter than the business (D-023). */
  | "owner-only-stricter"
  /** Read by a person: no session; the unguessable token (or portal login) confines every query to its own record. */
  | "capability-token";

export interface RouteReview {
  /** sha256 of the route source as read (line endings normalised). */
  sha256: string;
  verdict: ReviewVerdict;
  note: string;
}

export interface ReviewFile {
  schema: 1;
  reviews: Record<string, RouteReview>;
  /** Observations a person wants kept next to the route (not a verdict, not a gap). */
  findings?: Record<string, string>;
}

export interface UnscopedCall {
  call: string;
  line: number;
}

export interface RouteRecord {
  route: string;
  methods: string[];
  class: RouteClass;
  /** Prisma models touched directly, sorted. */
  models: string[];
  /** D-023 / assert-tenancy owners called, sorted. */
  helpers: string[];
  /** Calls with no scope evidence; present only for needs-review and reviewed. */
  unscoped?: UnscopedCall[];
  review?: { verdict: ReviewVerdict; note: string };
  /** Why a reviewed route fell back to needs-review. */
  reviewProblem?: string;
  /** A recorded observation about this route; see ReviewFile.findings. */
  finding?: string;
}

export interface Inventory {
  schema: 1;
  summary: Record<string, number>;
  routes: RouteRecord[];
}

/** Models that hold no tenant's data: reference data, platform logs, auth plumbing. */
export const NON_TENANT_MODELS: ReadonlySet<string> = new Set([
  "buildingCode",
  "regulatoryDocument",
  "regulatorySection",
  "citation",
  "insurancePolicyRequirement",
  "subscriptionTier",
  "interviewQuestion",
  "interviewStandardsMapping",
  "iicrcChunk",
  "standardsChunk",
  "appRelease",
  "exceptionReason",
  "permission",
  "rolePermission",
  "abnLookupCache",
  "promptVariant",
  "evaluationRun",
  "rateLimitHit",
  "idempotencyRecord",
  "cronJobRun",
  "databaseInstanceSentinel",
  "mediaCleanupTask",
  "nativeAuthNonce",
  "verificationToken",
  "passwordResetToken",
  "regulatoryDocument",
  "authorityFormTemplate",
  "formTemplateVersion",
  "agentDefinition",
  "gateCheck",
  "webhookEvent",
  "drNrpgWebhookLog",
  "drNrpgWebhookEvent",
  "brandAmbassadorPost",
  "contentPost",
  "contentAnalytics",
  "teacherUtterance",
  "teacherToolCall",
  "adminImpersonation",
  "outboundEmailDelivery",
  "overrideGovernanceReport",
]);

const PRISMA_OPS = new Set([
  "findUnique",
  "findUniqueOrThrow",
  "findFirst",
  "findFirstOrThrow",
  "findMany",
  "count",
  "aggregate",
  "groupBy",
  "create",
  "createMany",
  "createManyAndReturn",
  "update",
  "updateMany",
  "upsert",
  "delete",
  "deleteMany",
]);

const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

/** The D-023 owners and the single-purpose gates built on them. */
const REACH_HELPER_RE =
  /\b(assert\w*Tenancy|assertInspection\w+|assertReport\w+|assertFinancialWriter|assertPortalReportTenancy|resolve\w*Reach|resolveInspectionWrite|resolveInspectionFinancialReach|resolveTenantScope|resolveInvoiceableJob|resolvePriceableReport|invoiceableJobStillHeld|writeWithinInspectionScope|canLinkRecord|requireOwner)\s*\(/g;

/** A key that names whose record it is, or a filter built by a reach helper. */
const SCOPE_EVIDENCE_RE =
  /\b(userId|ownerId|createdById|organizationId|organisationId|workspaceId|orgId|ownerUserId|session|user|actorId)\b|\b\w+Where\b|\b\w+Filter\b|\breach\b|\bscope\b/;

export function normaliseForHash(source: string): string {
  return source.replace(/\r\n?/g, "\n");
}

export function routeSha256(source: string): string {
  return createHash("sha256").update(normaliseForHash(source), "utf8").digest("hex");
}

export function listRouteFiles(root: string): string[] {
  const out: string[] = [];
  const visit = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      if (name === "node_modules") continue;
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) visit(full);
      else if (name === "route.ts") {
        out.push(path.relative(root, full).split(path.sep).join("/"));
      }
    }
  };
  visit(path.join(root, "app", "api"));
  return out;
}

/** camelCase delegate names for every model in the schema. */
export function modelDelegates(schemaSource: string): Set<string> {
  const names = new Set<string>();
  for (const match of schemaSource.matchAll(/^model\s+(\w+)\s*\{/gm)) {
    names.add(match[1].charAt(0).toLowerCase() + match[1].slice(1));
  }
  return names;
}

interface CallFact {
  model: string;
  op: string;
  line: number;
  scoped: boolean;
}

interface RouteFacts {
  methods: string[];
  calls: CallFact[];
  rawSql: boolean;
  helpers: string[];
}

function methodsOf(sf: ts.SourceFile): string[] {
  const found = new Set<string>();
  for (const stmt of sf.statements) {
    const exported =
      ts.canHaveModifiers(stmt) &&
      ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (ts.isFunctionDeclaration(stmt) && exported && stmt.name) {
      if (HTTP_METHODS.includes(stmt.name.text)) found.add(stmt.name.text);
    } else if (ts.isVariableStatement(stmt) && exported) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && HTTP_METHODS.includes(decl.name.text)) {
          found.add(decl.name.text);
        }
      }
    } else if (
      ts.isExportDeclaration(stmt) &&
      stmt.exportClause &&
      ts.isNamedExports(stmt.exportClause)
    ) {
      for (const el of stmt.exportClause.elements) {
        if (HTTP_METHODS.includes(el.name.text)) found.add(el.name.text);
      }
    }
  }
  return HTTP_METHODS.filter((m) => found.has(m));
}

const CREATE_OPS = new Set(["create", "createMany", "createManyAndReturn"]);

function rootIdentifier(expr: ts.Expression): string | null {
  let cur: ts.Expression = expr;
  while (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) {
    cur = cur.expression;
  }
  return ts.isIdentifier(cur) ? cur.text : null;
}

/**
 * What a variable holds, as text: its initialiser plus every later assignment
 * into it (`where.userId = ...`, `Object.assign(where, ...)`). A filter built
 * in steps and passed as `where` is judged by all of its steps.
 */
function variableTexts(sf: ts.SourceFile): Map<string, string> {
  const texts = new Map<string, string>();
  const add = (name: string, text: string): void => {
    texts.set(name, `${texts.get(name) ?? ""} ${text}`);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      add(node.name.text, node.initializer.getText(sf));
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      const root = rootIdentifier(node.left);
      if (root) add(root, node.getText(sf));
    } else if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.expression.getText(sf) === "Object" &&
      node.expression.name.text === "assign" &&
      node.arguments.length > 1 &&
      ts.isIdentifier(node.arguments[0])
    ) {
      add(node.arguments[0].getText(sf), node.getText(sf));
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return texts;
}

/**
 * The text that must name an owner for a call to count as scoped: the `where`
 * of a read, update, delete or upsert; the `data` of a create. A variable is
 * replaced by what it holds, one level deep.
 */
function evidenceText(
  call: ts.CallExpression,
  op: string,
  sf: ts.SourceFile,
  varTexts: ReadonlyMap<string, string>,
): string {
  const first = call.arguments[0];
  if (!first || !ts.isObjectLiteralExpression(first)) return "";
  const key = CREATE_OPS.has(op) ? "data" : "where";
  let text = "";
  for (const prop of first.properties) {
    if (ts.isSpreadAssignment(prop)) {
      text += ` ${prop.expression.getText(sf)} ${varTexts.get(prop.expression.getText(sf)) ?? ""}`;
    } else if (prop.name && prop.name.getText(sf) === key) {
      if (ts.isShorthandPropertyAssignment(prop)) {
        text += ` ${key} ${varTexts.get(key) ?? ""}`;
      } else if (ts.isPropertyAssignment(prop)) {
        const init = prop.initializer;
        text += ` ${init.getText(sf)}`;
        if (ts.isIdentifier(init)) text += ` ${varTexts.get(init.text) ?? ""}`;
      }
    }
  }
  return text;
}

export function scanRoute(source: string, delegates: ReadonlySet<string>): RouteFacts {
  const sf = ts.createSourceFile("route.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const varTexts = variableTexts(sf);
  const calls: CallFact[] = [];
  let rawSql = false;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const op = node.expression.name.text;
      const target = node.expression.expression;
      if (PRISMA_OPS.has(op) && ts.isPropertyAccessExpression(target)) {
        const model = target.name.text;
        if (delegates.has(model)) {
          calls.push({
            model,
            op,
            line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
            scoped: SCOPE_EVIDENCE_RE.test(evidenceText(node, op, sf, varTexts)),
          });
        }
      } else if (/^\$(query|execute)Raw(Unsafe)?$/.test(op)) {
        rawSql = true;
      }
    } else if (
      ts.isTaggedTemplateExpression(node) &&
      ts.isPropertyAccessExpression(node.tag) &&
      /^\$(query|execute)Raw$/.test(node.tag.name.text)
    ) {
      rawSql = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  const helpers = new Set<string>();
  for (const m of source.matchAll(REACH_HELPER_RE)) helpers.add(m[1]);
  return { methods: methodsOf(sf), calls, rawSql, helpers: [...helpers].sort() };
}

export interface ClassifyInput {
  file: string;
  /** Route source exactly as on disk (hashed for reviews). */
  raw: string;
  delegates: ReadonlySet<string>;
  reviews: Record<string, RouteReview>;
}

export function classifyRoute(input: ClassifyInput): RouteRecord {
  const { file, raw, delegates, reviews } = input;
  const source = stripComments(raw);
  const facts = scanRoute(source, delegates);
  const tenantCalls = facts.calls.filter((c) => !NON_TENANT_MODELS.has(c.model));
  const base = {
    route: file,
    methods: facts.methods,
    models: [...new Set(facts.calls.map((c) => c.model))].sort(),
    helpers: facts.helpers,
  };
  const done = (cls: RouteClass): RouteRecord => ({ ...base, class: cls });

  // Deliberately public or secret-gated routes first: they have no session.
  if (file.startsWith("app/api/auth/")) return done("auth-framework");
  if (file.startsWith("app/api/cron/")) return done("cron-secret");
  if (file.startsWith("app/api/webhooks/")) return done("webhook");
  if (file.startsWith("app/api/internal/")) return done("internal-bearer");
  if (isPrefixMatch(file, EXEMPT_ROUTE_PREFIXES)) return done("internal-bearer");
  if (file.startsWith("app/api/test/") && hasTestHelperEnvGuard(source)) {
    return done("test-helper");
  }

  const gated = isGated(file, raw);
  const toUnscoped = (calls: CallFact[]): UnscopedCall[] => {
    const list = calls.map((c) => ({ call: `${c.model}.${c.op}`, line: c.line }));
    if (facts.rawSql) list.push({ call: "raw-sql", line: 0 });
    return list;
  };
  // Left: touches tenant data and nothing in the route proves it is confined.
  const reviewOrOpen = (unscoped: UnscopedCall[]): RouteRecord => {
    const review = reviews[file];
    const open: RouteRecord = { ...base, class: "needs-review", unscoped };
    if (!review) return open;
    if (review.sha256 !== routeSha256(raw)) {
      return {
        ...open,
        reviewProblem: "review is for different bytes: the route changed after it was read",
      };
    }
    return {
      ...base,
      class: "reviewed",
      unscoped,
      review: { verdict: review.verdict, note: review.note },
    };
  };

  // A public or capability-token route with no session: its only proof of who
  // is calling is the token it was given, so any tenant data it touches needs a
  // person to confirm the token confines it. A route under a public prefix that
  // DOES authenticate a session is judged as an ordinary route below.
  if (isPublicTokenRoute(file) && !gated) {
    if (tenantCalls.length === 0 && !facts.rawSql) return done("public-token");
    return reviewOrOpen(toUnscoped(tenantCalls));
  }

  if (!gated) return done("no-gate");
  if (source.includes("verifyAdminFromDb(")) return done("admin");

  if (facts.helpers.length > 0) return done("reach-helper");
  if (facts.calls.length === 0 && !facts.rawSql) return done("no-data");
  const unscoped = toUnscoped(tenantCalls.filter((c) => !c.scoped));
  if (unscoped.length === 0) return done("scoped");
  return reviewOrOpen(unscoped);
}

export function buildInventory(args: {
  root: string;
  schemaSource: string;
  reviews: Record<string, RouteReview>;
  findings?: Record<string, string>;
}): Inventory {
  const delegates = modelDelegates(args.schemaSource);
  const routes = listRouteFiles(args.root).map((file) => {
    const record = classifyRoute({
      file,
      raw: readFileSync(path.join(args.root, file), "utf8"),
      delegates,
      reviews: args.reviews,
    });
    const finding = args.findings?.[file];
    return finding ? { ...record, finding } : record;
  });
  const summary: Record<string, number> = {};
  for (const r of routes) summary[r.class] = (summary[r.class] ?? 0) + 1;
  return {
    schema: 1,
    summary: Object.fromEntries(Object.entries(summary).sort(([a], [b]) => (a < b ? -1 : 1))),
    routes,
  };
}

/** The exact text of the committed file. One writer, one format. */
export function serialiseInventory(inventory: Inventory): string {
  return `${JSON.stringify(inventory, null, 2)}\n`;
}

/** Reviews whose route is gone, or no longer needs one: dead weight that hides drift. */
export function staleReviews(
  inventory: Inventory,
  reviews: Record<string, RouteReview>,
): string[] {
  const reviewed = new Set(
    inventory.routes.filter((r) => r.class === "reviewed").map((r) => r.route),
  );
  return Object.keys(reviews)
    .filter((route) => !reviewed.has(route))
    .sort();
}

export function readReviews(root: string): ReviewFile {
  const file = path.join(root, "docs", "security", "route-tenancy-reviews.json");
  return JSON.parse(readFileSync(file, "utf8")) as ReviewFile;
}
