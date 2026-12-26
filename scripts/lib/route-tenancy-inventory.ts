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
 * lands in `needs-review`, which the guard refuses unless the route is on the
 * founder-approved, shrink-only pending list pinned to its bytes
 * (`docs/security/route-tenancy-pending.json`).
 *
 * Classes (first match wins):
 *   auth-framework  /api/auth/*: the sign-in machinery itself.
 *   cron-secret     /api/cron/*: bearer CRON_SECRET, no session.
 *   webhook         /api/webhooks/*: provider signature, no session.
 *   internal-bearer /api/internal/*: dedicated bearer secret, no session.
 *   public-token    deliberate public or capability-token route (the owner of
 *                   that list is scripts/lib/audit-api-routes.ts).
 *   test-helper     /api/test/* behind the ALLOW_TEST_HELPERS gate.
 *   admin           every handler returns early on verifyAdminFromDb (imported from
 *                   lib/admin-auth) before any data: platform administrators.
 *   reach-helper    calls an owner of D-023 reach, imported from lib/auth/assert-tenancy.
 *   scoped          every Prisma call on a tenant model has a caller-derived owner
 *                   value in its parsed where (or create data).
 *   no-data         authenticated, no Prisma call, and every module it loads is on the pure allow-list (delegates to lib/).
 *   reviewed        a person read the route and recorded the verdict, pinned to
 *                   the exact bytes read (docs/security/route-tenancy-reviews.json).
 *   needs-review    a required proof is missing. THE GAP
 *                   CLASS: the guard fails on any route here that is not on the
 *                   shrink-only pending list (pendingProblems, below).
 *   no-gate         not exempt and not authenticated. Also a failure.
 *
 * A settled class (admin, reach-helper, scoped, no-data) needs parsed proof:
 * admin and reach helpers must resolve to real imports. Owner scope requires
 * both a filter key and a caller-derived value. After the admin check, raw
 * SQL and unresolved client use take precedence over a reach helper.
 *
 * NAMED LIMITS (the record is a floor, not proof):
 *   1. RA-9176: a reach helper call settles the route without proving its
 *      result flows into each operation. Scope recognises a limited set of
 *      caller-derived values, including a lookup of the caller's user row.
 *   2. Data access inside lib/ is not followed. A route that only calls lib/,
 *      or hands the bare client to it, is `no-data`: the lib function owns the
 *      scope, and is reviewed with its owner. An admin gate inside a local
 *      helper is not followed either; such a route needs a person.
 *   3. After the gate check, only strict admin proof settles raw SQL.
 *   4. The live gate check follows names to an early exit and honours the
 *      separate API audit's reviewed route pins. It does not prove that
 *      every handler checks a session or that a signature check succeeds.
 *   NL6. In-repo modules are trusted under NL2 except @/lib/supabase and
 *        @/lib/supabase-server, which return raw clients. Global fetch is not counted.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import {
  EXEMPT_ROUTE_PREFIXES,
  isGated,
  isPrefixMatch,
  isPublicTokenRoute,
  REVIEWED_ROUTE_GATES,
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

/** D8: every stated rule. Each id is named by at least one K1 guard fixture as `[rule:<id>]`. */
export const TENANCY_RULE_IDS: readonly string[] = [
  "D1-last-write", // a later write to the same owner key replaces the earlier value
  "D1-computed-key", // a computed key whose name cannot be read cancels earlier proof
  "D1-unseen-spread", // a spread the scan cannot see into cancels earlier proof
  "D1-visible-spread", // a visible spread proves a key only if every branch leaves it proven
  "D1-create-data", // in a create, only the data object can prove the owner
  "D2-local-functions", // a range touches data through a same-file function it names
  "D2-containers", // a range touches data through a member of a same-file object or class
  "D2-depth-cap", // following local functions stops at depth 8, and the cap counts as data
  "D3-guard-forms", // the test guard is the imported helper or the ALLOW_TEST_HELPERS comparison
  "D3-polarity", // the guard returns early only when helpers are blocked (!= / !==, not negated, not under &&)
  "D3-every-handler", // every exported handler carries the guard
  "D3-before-data", // the guard comes before any statement that touches data
  "D4-extensions", // route.ts, .tsx, .js, .jsx, .mjs, .cjs and nothing else are route files
  "D4-script-kind", // a route file is parsed with the script kind of its extension
  "D5-finally", // a finally around the admin gate must not touch data
  "D5-gate-result", // a session gate counts only if its result controls an early return
  "D5-live-fn", // a session gate counts only inside a function that runs on a request
  "D6-data-clients", // no-data needs every loaded module to be shown pure
  "D6-dynamic-loads", // import(), require() and createRequire loads are checked, and a non-literal load is a client
  "D7-catch-exits", // a catch around the admin gate must exit without touching data
  "D7-refusal-clean", // the admin gate's refusal branch must exit without touching data
  "D7-test-blocked-clean", // the test guard's blocked branch must exit without touching data
];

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

// RA-9119 K1: excluded from the non-tenant list for these reasons.
// interviewStandardsMapping: belongs to InterviewSession (userId)
// exceptionReason: belongs to EvidenceItem -> Inspection, approvedById
// rolePermission: belongs to WorkspaceRole (workspaceId)
// idempotencyRecord: responseBody stores tenant API responses
// verificationToken: identifier is a user email
// passwordResetToken: email column
// formTemplateVersion: belongs to FormTemplate (userId), changedBy
// webhookEvent: integrationId -> Integration (tenant), payload
// drNrpgWebhookLog: jobSync -> tenant job, payload
// drNrpgWebhookEvent: integrationId -> DrNrpgIntegration (tenant)
// contentPost: jobId -> ContentJob (userId)
// contentAnalytics: postId -> ContentPost -> ContentJob (userId)
// teacherUtterance: session -> LiveTeacherSession (userId, inspectionId), content
// teacherToolCall: session -> LiveTeacherSession (userId), args/result
// adminImpersonation: adminUserId, targetUserId, ipAddress
// outboundEmailDelivery: recipient email

/** Models that hold no tenant's data: reference data, platform logs, auth plumbing. */
export const NON_TENANT_MODELS: ReadonlySet<string> = new Set([
  "buildingCode",
  "regulatoryDocument",
  "regulatorySection",
  "citation",
  "insurancePolicyRequirement",
  "subscriptionTier",
  "interviewQuestion",
  "iicrcChunk",
  "standardsChunk",
  "appRelease",
  "permission",
  "abnLookupCache",
  "promptVariant",
  "evaluationRun",
  "rateLimitHit",
  "cronJobRun",
  "databaseInstanceSentinel",
  "mediaCleanupTask",
  "nativeAuthNonce",
  "regulatoryDocument",
  "authorityFormTemplate",
  "agentDefinition",
  "gateCheck",
  "brandAmbassadorPost",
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

/** The modules whose exports a route must import for its evidence to count. */
const PRISMA_MODULE = "@/lib/prisma";
const ADMIN_MODULE = "@/lib/admin-auth";
export const TENANCY_MODULE = "@/lib/auth/assert-tenancy";

/** Where the caller's session comes from: function name -> the modules it may be imported from. */
const SESSION_SOURCES: ReadonlyArray<{ name: string; modules: readonly string[] }> = [
  { name: "getServerSession", modules: ["next-auth", "next-auth/next"] },
  { name: "getApiSession", modules: ["@/lib/auth/get-api-session"] },
];

/**
 * The D-023 owners and the single-purpose gates built on them. Every name is an
 * export of TENANCY_MODULE (the guard test checks this), and only a call to the
 * name as imported, unshadowed, from that module counts.
 */
export const REACH_HELPERS: ReadonlySet<string> = new Set([
  "assertFinancialWriter",
  "assertInspectionAssignedWrite",
  "assertInspectionCapturable",
  "assertInspectionReadable",
  "assertInspectionTenancy",
  "assertPortalReportTenancy",
  "assertReportLinkable",
  "assertReportTenancy",
  "canLinkRecord",
  "invoiceableJobStillHeld",
  "resolveClientReach",
  "resolveInspectionFinancialReach",
  "resolveInspectionReach",
  "resolveInspectionWrite",
  "resolveInspectionWriteReach",
  "resolveInvoiceReach",
  "resolveInvoiceableJob",
  "resolveLeadReach",
  "resolveLeadWriteReach",
  "resolveOwnReach",
  "resolvePriceableReport",
  "resolveReportFinancialReach",
  "resolveReportReach",
  "resolveTotalsReach",
  "writeWithinInspectionScope",
]);

/**
 * Owner keys must occur in the parsed filter with a caller-derived value.
 * a value, a comment or a variable name proves nothing.
 */
const OWNER_KEYS: ReadonlySet<string> = new Set([
  "userId",
  "ownerId",
  "createdById",
  "organizationId",
  "organisationId",
  "workspaceId",
  "orgId",
  "ownerUserId",
  "actorId",
]);

/** Relations to an owner: under one of these, the related row's `id` is an owner key. */
const OWNER_RELATIONS: ReadonlySet<string> = new Set([
  "user",
  "owner",
  "createdBy",
  "organization",
  "organisation",
  "workspace",
]);

/** Relation filter operators that carry the relation's meaning down one level. */
const RELATION_PASS_THROUGH: ReadonlySet<string> = new Set(["is", "connect"]);

/**
 * Filter operators that do not confine: a match under them can still be
 * another tenant's row (`comments: { some: { userId } }` is any report I
 * commented on, not my report).
 */
const NON_CONFINING_KEYS: ReadonlySet<string> = new Set([
  "OR",
  "NOT",
  "none",
  "every",
  "some",
  "isNot",
]);

export function normaliseForHash(source: string): string {
  return source.replace(/\r\n?/g, "\n");
}

export function routeSha256(source: string): string {
  return createHash("sha256").update(normaliseForHash(source), "utf8").digest("hex");
}

/** The one definition of a route file name: route.ts, .tsx, .js, .jsx, .mjs, .cjs. */
export const ROUTE_FILE_PATTERN = /^route\.(ts|tsx|js|jsx|mjs|cjs)$/;

export function listRouteFiles(root: string): string[] {
  const out: string[] = [];
  const visit = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      if (name === "node_modules") continue;
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) visit(full);
      else if (ROUTE_FILE_PATTERN.test(name)) {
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

/** The operation recorded for a model use the scan could not tie to a filter. */
export const UNRESOLVED_OP = "unresolved";

/** The model recorded when the scan could not tell which model a client use reaches. */
const UNKNOWN_MODEL = "?";

interface CallFact {
  /** Delegate name, or UNKNOWN_MODEL. */
  model: string;
  /** Prisma operation, or UNRESOLVED_OP (alias, dynamic access, delegate handed on). */
  op: string;
  line: number;
  /** Source range of the use, for "before any data" checks. */
  start: number;
  end: number;
  scoped: boolean;
}

interface RouteFacts {
  dataClients: DataClient[];
  methods: string[];
  calls: CallFact[];
  rawSql: boolean;
  helpers: string[];
  /** Every exported handler returns early on a failed verifyAdminFromDb from ADMIN_MODULE. */
  adminGated: boolean;
  /** Admin refusal and catches exit without data access, and finally touches no data. */
  adminStrict: boolean;
  testHelperGated: boolean;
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

function unwrap(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isTypeAssertionExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function propertyName(name: ts.PropertyName | undefined): string | null {
  if (!name) return null;
  if (ts.isComputedPropertyName(name)) {
    const key = unwrap(name.expression);
    return ts.isStringLiteral(key) ? key.text : null;
  }
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return null;
}

const lineOf = (sf: ts.SourceFile, node: ts.Node): number =>
  sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

/** How often the file declares each name. An import declared again anywhere is shadowed. */
function declarationCounts(sf: ts.SourceFile): Map<string, number> {
  const counts = new Map<string, number>();
  const bump = (name: string): void => {
    counts.set(name, (counts.get(name) ?? 0) + 1);
  };
  const bindName = (name: ts.BindingName): void => {
    if (ts.isIdentifier(name)) bump(name.text);
    else for (const el of name.elements) if (!ts.isOmittedExpression(el)) bindName(el.name);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) || ts.isParameter(node)) {
      bindName(node.name);
    } else if (
      (ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isClassDeclaration(node) ||
        ts.isClassExpression(node)) &&
      node.name
    ) {
      bump(node.name.text);
    } else if (
      (ts.isImportSpecifier(node) || ts.isImportClause(node) || ts.isNamespaceImport(node)) &&
      node.name
    ) {
      bump(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return counts;
}

/**
 * Local name -> imported name, for each of `names` imported as a value from
 * `module` under a local name the file declares nowhere else.
 */
function importedNames(
  sf: ts.SourceFile,
  counts: ReadonlyMap<string, number>,
  module: string | ((specifier: string) => boolean),
  names: ReadonlySet<string>,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const stmt of sf.statements) {
    if (
      !ts.isImportDeclaration(stmt) ||
      !ts.isStringLiteral(stmt.moduleSpecifier) ||
      (typeof module === "string" ? stmt.moduleSpecifier.text !== module : !module(stmt.moduleSpecifier.text)) ||
      stmt.importClause?.isTypeOnly
    ) {
      continue;
    }
    const bindings = stmt.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const el of bindings.elements) {
      if (el.isTypeOnly) continue;
      const imported = (el.propertyName ?? el.name).text;
      const local = el.name.text;
      if (names.has(imported) && counts.get(local) === 1) out.set(local, imported);
    }
  }
  return out;
}

/** True when `id` reads a value (not a declaration, property name, label or type). */
function isValueReference(id: ts.Identifier): boolean {
  const parent = id.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === id) return false;
  if (ts.isPropertyAssignment(parent) && parent.name === id) return false;
  if (ts.isImportSpecifier(parent) || ts.isImportClause(parent)) return false;
  if (
    (ts.isVariableDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isBindingElement(parent) ||
      ts.isFunctionDeclaration(parent)) &&
    parent.name === id
  ) {
    return false;
  }
  for (let cur: ts.Node = id; cur.parent; cur = cur.parent) {
    if (ts.isTypeNode(cur)) return false;
  }
  return true;
}

/** A step statement that adds to a filter variable: a key and value, or an object of keys. */
interface KeyStep {
  key: string;
  value: ts.Expression | null; // null invalidates a key on a possible write
}
type Step = ts.ObjectLiteralExpression | KeyStep;
const isKeyStep = (s: Step | ts.ObjectLiteralElementLike): s is KeyStep => !("kind" in s);

/** One value an expression can hold: an object literal with its step-added keys, or nothing. */
type Candidate = { literal: ts.ObjectLiteralExpression; steps: Step[] } | "empty";

/**
 * The values a name can hold where `use` reads it, from the nearest enclosing
 * declaration before `use` in this function's scopes. For a `const` (or a
 * `let` never reassigned) that is its initialiser plus the unconditional
 * statements in the same block, before `use`, that write keys to it
 * (`where.userId = ...`, `Object.assign(where, {...})`); an addition inside an
 * `if` or a callback is not proof. A reassigned `let` holds its initialiser or
 * any value assigned to it. Null - the scan cannot say what it holds - when
 * the name is a parameter or undeclared, or when, before `use`, it is
 * written in a way the scan cannot order: a nested or dynamic write, a
 * `delete`, an `Object.assign` of something not visible, any write to a
 * reassigned `let`, or the name handed to a function that could change it.
 */
function findDeclaration(
  use: ts.Identifier,
): { decl: ts.VariableDeclaration; declIndex: number; scope: ts.Block | ts.SourceFile } | null {
  const name = use.text;
  for (let cur: ts.Node = use; cur.parent; cur = cur.parent) {
    const scope = cur.parent;
    if (ts.isFunctionLike(scope)) {
      for (const p of scope.parameters) {
        if (ts.isIdentifier(p.name) && p.name.text === name) return null;
      }
    }
    if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue;
    let found: { decl: ts.VariableDeclaration; declIndex: number } | null = null;
    scope.statements.forEach((stmt, i) => {
      if (!ts.isVariableStatement(stmt) || stmt.end > use.pos) return;
      for (const d of stmt.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.name.text === name) found = { decl: d, declIndex: i };
      }
    });
    if (found) return { ...(found as { decl: ts.VariableDeclaration; declIndex: number }), scope };
  }
  return null;
}

/** The initialiser of the `const` that `use` reads, or null (a param, a `let`, undeclared). */
function constValue(use: ts.Identifier): ts.Expression | null {
  const found = findDeclaration(use);
  if (!found || !found.decl.initializer) return null;
  const list = found.decl.parent;
  return ts.isVariableDeclarationList(list) && (list.flags & ts.NodeFlags.Const) !== 0
    ? found.decl.initializer
    : null;
}

function resolveBinding(
  use: ts.Identifier,
): { values: ts.Expression[]; steps: Step[] } | null {
  const name = use.text;
  const isName = (e: ts.Expression): boolean => {
    const u = unwrap(e);
    return ts.isIdentifier(u) && u.text === name;
  };
  {
    const found = findDeclaration(use);
    if (!found) return null;
    const { declIndex, scope } = found;
    const stmts = scope.statements;
    const declared: ts.VariableDeclaration = found.decl;
    if (!declared.initializer) return null;

    const reassigned: ts.Expression[] = [];
    const scanReassign = (node: ts.Node): void => {
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
        isName(node.left)
      ) {
        reassigned.push(node.right);
      }
      ts.forEachChild(node, scanReassign);
    };
    scanReassign(scope);

    // Statements that run unconditionally between the declaration and `use`.
    const unconditional = new Set<ts.Node>();
    for (let i = declIndex + 1; i < stmts.length && stmts[i].end <= use.pos; i++) {
      if (ts.isExpressionStatement(stmts[i])) unconditional.add(stmts[i]);
    }
    const isUnconditional = (node: ts.Node): boolean =>
      ts.isExpressionStatement(node.parent) && unconditional.has(node.parent);

    const steps: Step[] = [];
    let unknown = false;
    const addKey = (key: string, at: ts.BinaryExpression): void => {
      if (reassigned.length > 0) {
        unknown = true;
        return;
      }
      // Conditional and compound writes can invalidate proof but cannot supply it.
      const definite = isUnconditional(at) && at.operatorToken.kind === ts.SyntaxKind.EqualsToken;
      steps.push({ key, value: definite ? at.right : null });
    };
    const scanWrites = (node: ts.Node): void => {
      if (unknown || node.pos >= use.pos || node === declared) return;
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
      ) {
        const left = unwrap(node.left);
        if (
          (ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left)) &&
          !isName(left) &&
          rootIdentifierIs(left, name)
        ) {
          if (!isName(left.expression)) unknown = true; // nested write: where.a.b = ...
          else if (ts.isPropertyAccessExpression(left)) addKey(left.name.text, node);
          else if (ts.isStringLiteral(left.argumentExpression)) {
            addKey(left.argumentExpression.text, node);
          } else unknown = true; // computed key
        }
      } else if (ts.isDeleteExpression(node) && rootIdentifierIs(unwrap(node.expression), name)) {
        unknown = true;
      } else if (ts.isCallExpression(node)) {
        const callee = unwrap(node.expression);
        const isAssign =
          ts.isPropertyAccessExpression(callee) &&
          ts.isIdentifier(callee.expression) &&
          callee.expression.text === "Object" &&
          callee.name.text === "assign";
        node.arguments.forEach((arg, i) => {
          if (!isName(arg) || unwrap(arg) === use) return;
          if (!(isAssign && i === 0)) unknown = true; // handed to a function that may change it
        });
        if (isAssign && node.arguments.length > 0 && isName(node.arguments[0])) {
          for (const arg of node.arguments.slice(1)) {
            const lit = unwrap(arg);
            if (!ts.isObjectLiteralExpression(lit) || reassigned.length > 0) {
              unknown = true;
              continue;
            }
            if (isUnconditional(node)) steps.push(lit);
            else {
              for (const prop of lit.properties) {
                const key = propertyName(prop.name);
                if (key === null) unknown = true;
                else steps.push({ key, value: null });
              }
            }
          }
        }
      }
      ts.forEachChild(node, scanWrites);
    };
    scanWrites(scope);
    if (unknown) return null;
    if (reassigned.length > 0) return { values: [declared.initializer, ...reassigned], steps: [] };
    return { values: [declared.initializer], steps };
  }
}

/** True when the innermost object of a property chain is the identifier `name`. */
function rootIdentifierIs(expr: ts.Expression, name: string): boolean {
  let cur = unwrap(expr);
  while (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) {
    cur = unwrap(cur.expression);
  }
  return ts.isIdentifier(cur) && cur.text === name;
}

/**
 * Every value an expression can evaluate to: object literals (directly,
 * through a resolved variable, or as a branch of `c ? a : b` or `c && a`) and
 * nothing (`null`, `undefined`, `false`). Null when any branch is a call, a
 * parameter or anything else the scan cannot see into.
 */
function candidatesOf(expr: ts.Expression, depth = 0): Candidate[] | null {
  if (depth > 8) return null;
  const e = unwrap(expr);
  if (ts.isObjectLiteralExpression(e)) return [{ literal: e, steps: [] }];
  if (
    e.kind === ts.SyntaxKind.NullKeyword ||
    e.kind === ts.SyntaxKind.FalseKeyword ||
    (ts.isIdentifier(e) && e.text === "undefined")
  ) {
    return ["empty"];
  }
  const join = (parts: ts.Expression[], extraSteps: Step[]): Candidate[] | null => {
    const out: Candidate[] = [];
    for (const part of parts) {
      const c = candidatesOf(part, depth + 1);
      if (!c) return null;
      for (const one of c) {
        out.push(one === "empty" ? one : { literal: one.literal, steps: [...one.steps, ...extraSteps] });
      }
    }
    return out;
  };
  if (ts.isConditionalExpression(e)) return join([e.whenTrue, e.whenFalse], []);
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
    const right = candidatesOf(e.right, depth + 1);
    return right ? [...right, "empty"] : null;
  }
  if (ts.isIdentifier(e)) {
    const binding = resolveBinding(e);
    return binding ? join(binding.values, binding.steps) : null;
  }
  return null;
}

/** Only keys whose last write proves in every possible branch survive. */
function finalKeysProve(
  obj: Exclude<Candidate, "empty">,
  proves: (key: string, value: ts.Expression) => boolean,
): boolean {
  // A hidden spread anywhere inside a spread operand makes that operand opaque.
  const apply = (candidate: Candidate, prior: Set<string>, depth: number): Set<string> | null => {
    if (candidate === "empty") return prior;
    if (depth > 8) return null;
    let keys = new Set(prior);
    const write = (key: string | null, value: ts.Expression | null): void => {
      if (key === null) keys.clear();
      else if (value && proves(key, value)) keys.add(key);
      else keys.delete(key);
    };
    for (const prop of [...candidate.literal.properties, ...candidate.steps]) {
      if (isKeyStep(prop)) {
        write(prop.key, prop.value);
      } else if (ts.isSpreadAssignment(prop) || ts.isObjectLiteralExpression(prop)) {
        const branches = candidatesOf(ts.isSpreadAssignment(prop) ? prop.expression : prop);
        const results = branches?.map((branch) => apply(branch, keys, depth + 1));
        if (!results?.[0] || results.includes(null)) {
          if (depth > 0) return null;
          keys.clear();
        } else {
          keys = new Set([...results[0]].filter((key) => results.every((r) => r?.has(key))));
        }
      } else {
        const value = ts.isPropertyAssignment(prop) ? prop.initializer
          : ts.isShorthandPropertyAssignment(prop) ? prop.name : null;
        write(propertyName(prop.name), value);
      }
    }
    return keys;
  };
  return !!apply(obj, new Set(), 0)?.size;
}

/**
 * A caller-derived owner value can appear at the top level, under AND,
 * under a relation filter or inside a compound unique key. An owner
 * relation also accepts a caller-derived `id`. Keys under OR, NOT,
 * none, every or isNot do not confine. A spread the scan cannot see into,
 * placed after the owner key, could overwrite it, so it cancels the proof.
 * When the filter can hold several values, every one of them must prove.
 */
function provesOwner(ctx: OwnerContext, expr: ts.Expression, idIsOwner: boolean, depth = 0): boolean {
  if (depth > 8) return false;
  const e = unwrap(expr);
  if (ts.isArrayLiteralExpression(e)) {
    return e.elements.length > 0 && e.elements.every((el) => provesOwner(ctx, el, idIsOwner, depth + 1));
  }
  const cands = candidatesOf(e);
  if (!cands || cands.length === 0) return false;
  return cands.every((c) => c !== "empty" && literalProvesOwner(ctx, c, idIsOwner, depth));
}

function literalProvesOwner(
  ctx: OwnerContext,
  obj: { literal: ts.ObjectLiteralExpression; steps: Step[] },
  idIsOwner: boolean,
  depth: number,
): boolean {
  return finalKeysProve(obj, (key, value) => {
    if (NON_CONFINING_KEYS.has(key)) return false;
    if (OWNER_KEYS.has(key) || (key === "id" && idIsOwner)) return isCallerValue(ctx, value);
    if (key === "AND") {
      const v = unwrap(value);
      const parts = ts.isArrayLiteralExpression(v) ? v.elements : [v];
      return parts.some((part) => provesOwner(ctx, part, false, depth + 1));
    }
    const childIdIsOwner = OWNER_RELATIONS.has(key) || (idIsOwner && RELATION_PASS_THROUGH.has(key));
    return provesOwner(ctx, value, childIdIsOwner, depth + 1);
  });
}

interface OwnerContext {
  sessionFns: ReadonlySet<string>;
  helpers: ReadonlyMap<string, string>;
}

/** The initialiser of the const declaration (plain name or destructured) that binds `use`. */
function boundInit(use: ts.Identifier): ts.Expression | null {
  const name = use.text;
  const binds = (n: ts.BindingName): boolean =>
    ts.isIdentifier(n)
      ? n.text === name
      : n.elements.some((el) => !ts.isOmittedExpression(el) && binds(el.name));
  for (let cur: ts.Node = use; cur.parent; cur = cur.parent) {
    const scope = cur.parent;
    if (ts.isFunctionLike(scope)) {
      for (const p of scope.parameters) if (binds(p.name)) return null;
    }
    if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue;
    let found: ts.VariableDeclaration | null = null;
    for (const stmt of scope.statements) {
      if (!ts.isVariableStatement(stmt) || stmt.end > use.pos) continue;
      for (const d of stmt.declarationList.declarations) if (binds(d.name)) found = d;
    }
    if (found) {
      const list = found.parent;
      const isConst = ts.isVariableDeclarationList(list) && (list.flags & ts.NodeFlags.Const) !== 0;
      return isConst && found.initializer ? found.initializer : null;
    }
  }
  return null;
}

/** True when the expression is (a part of) what an imported reach helper returned. */
function helperDerived(ctx: OwnerContext, expr: ts.Expression, depth = 0): boolean {
  if (depth > 8 || ctx.helpers.size === 0) return false;
  const e = unwrap(expr);
  if (ts.isAwaitExpression(e)) return helperDerived(ctx, e.expression, depth + 1);
  if (ts.isCallExpression(e)) {
    const c = unwrap(e.expression);
    return ts.isIdentifier(c) && ctx.helpers.has(c.text);
  }
  if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) {
    return helperDerived(ctx, e.expression, depth + 1);
  }
  if (ts.isIdentifier(e)) {
    const init = boundInit(e);
    return init !== null && helperDerived(ctx, init, depth + 1);
  }
  return false;
}

const hasOptionalChain = (e: ts.Expression): boolean => {
  let cur: ts.Expression = e;
  for (;;) {
    const u = unwrap(cur);
    if (ts.isPropertyAccessExpression(u) || ts.isElementAccessExpression(u)) {
      if (u.questionDotToken) return true;
      cur = u.expression;
    } else return false;
  }
};

/** `S` is a const bound to `await <sessionFn>(...)`. */
function isSessionConst(ctx: OwnerContext, id: ts.Identifier): boolean {
  const v = constValue(id);
  if (v === null) return false;
  let init = unwrap(v);
  if (!ts.isAwaitExpression(init)) return false;
  init = unwrap(init.expression);
  return ts.isCallExpression(init) && ts.isIdentifier(init.expression) && ctx.sessionFns.has(init.expression.text);
}

/** `S.user.<field>` with S a session const, no optional chaining. */
function isSessionUserField(ctx: OwnerContext, expr: ts.Expression, fields: readonly string[]): boolean {
  const e = unwrap(expr);
  if (hasOptionalChain(e)) return false;
  if (!ts.isPropertyAccessExpression(e) || !fields.includes(e.name.text)) return false;
  const user = unwrap(e.expression);
  if (!ts.isPropertyAccessExpression(user) || user.name.text !== "user") return false;
  const sess = unwrap(user.expression);
  return ts.isIdentifier(sess) && isSessionConst(ctx, sess);
}

const USER_FINDS = new Set(["findUnique", "findUniqueOrThrow", "findFirst", "findFirstOrThrow"]);

/** `U` is a const bound to `await <client>.user.find*({ where: { id: <caller id> | email: S.user.email } })`. */
function isCallerUserRow(ctx: OwnerContext, id: ts.Identifier, depth: number): boolean {
  const v = constValue(id);
  if (v === null) return false;
  let init = unwrap(v);
  if (!ts.isAwaitExpression(init)) return false;
  init = unwrap(init.expression);
  if (!ts.isCallExpression(init)) return false;
  const callee = unwrap(init.expression);
  if (!ts.isPropertyAccessExpression(callee) || !USER_FINDS.has(callee.name.text)) return false;
  const model = unwrap(callee.expression);
  if (!ts.isPropertyAccessExpression(model) || model.name.text !== "user") return false;
  const arg = init.arguments[0] ? unwrap(init.arguments[0]) : null;
  if (!arg || !ts.isObjectLiteralExpression(arg)) return false;
  for (const p of arg.properties) {
    if (!ts.isPropertyAssignment(p) || propertyName(p.name) !== "where") continue;
    const w = unwrap(p.initializer);
    if (!ts.isObjectLiteralExpression(w)) return false;
    return w.properties.some((q) => {
      const k = ts.isPropertyAssignment(q) || ts.isShorthandPropertyAssignment(q) ? propertyName(q.name) : null;
      const val = ts.isPropertyAssignment(q) ? q.initializer : ts.isShorthandPropertyAssignment(q) ? q.name : null;
      if (!val) return false;
      if (k === "id") return isSessionUserField(ctx, val, ["id"]) || isCallerValueId(ctx, val, depth + 1);
      if (k === "email") return isSessionUserField(ctx, val, ["email"]);
      return false;
    });
  }
  return false;
}

/** A const that is exactly S.user.id. */
function isCallerValueId(ctx: OwnerContext, expr: ts.Expression, depth: number): boolean {
  if (depth > 6) return false;
  const e = unwrap(expr);
  if (ts.isIdentifier(e)) {
    const v = constValue(e);
    return v !== null && isCallerValueId(ctx, v, depth + 1);
  }
  return isSessionUserField(ctx, e, ["id"]);
}

/**
 * r1: the value of an owner key is a positive proof of the caller: S.user.id,
 * S.user.organizationId, the caller's user row's id/organizationId,
 * a const assigned exactly from one of those, or what a reach helper
 * returned. Everything else (literal, request value, operator object, null,
 * undefined, optional chain, param) is not proof.
 */
function isCallerValue(ctx: OwnerContext, expr: ts.Expression, depth = 0): boolean {
  if (depth > 6) return false;
  const e = unwrap(expr);
  if (e.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(e) && e.text === "undefined")) return false;
  if (helperDerived(ctx, e)) return true;
  if (ts.isIdentifier(e)) {
    const v = constValue(e);
    return v !== null && isCallerValue(ctx, v, depth + 1);
  }
  if (isSessionUserField(ctx, e, ["id", "organizationId"])) return true;
  if (!ts.isPropertyAccessExpression(e) || hasOptionalChain(e)) return false;
  if (e.name.text !== "id" && e.name.text !== "organizationId") return false;
  const obj = unwrap(e.expression);
  return ts.isIdentifier(obj) && isCallerUserRow(ctx, obj, depth);
}

/**
 * Direct user-row lookups retain the B1 proof of `S.user.id` where
 * S is a const bound to `await getServerSession(...)` or `await
 * getApiSession(...)`, imported unshadowed from its own module; or a const
 * bound directly to that expression. Anything else - a param, the body, a
 * reassigned variable, another object's `id` - is not the caller's id.
 */
function isCallerUserId(expr: ts.Expression, sessionFns: ReadonlySet<string>, depth = 0): boolean {
  const e = unwrap(expr);
  if (ts.isIdentifier(e)) {
    if (depth > 0) return false;
    const value = constValue(e);
    return value !== null && isCallerUserId(value, sessionFns, depth + 1);
  }
  if (!ts.isPropertyAccessExpression(e) || e.name.text !== "id") return false;
  const user = unwrap(e.expression);
  if (!ts.isPropertyAccessExpression(user) || user.name.text !== "user") return false;
  const session = unwrap(user.expression);
  if (!ts.isIdentifier(session)) return false;
  const value = constValue(session);
  if (value === null) return false;
  let init = unwrap(value);
  if (!ts.isAwaitExpression(init)) return false;
  init = unwrap(init.expression);
  return ts.isCallExpression(init) && ts.isIdentifier(init.expression) && sessionFns.has(init.expression.text);
}

/**
 * `user` read or written by its own `id`, when that id is the caller's (see
 * isCallerUserId): the where holds that one key and nothing else.
 */
function isOwnUserRow(model: string, value: ts.Expression, sessionFns: ReadonlySet<string>): boolean {
  if (model !== "user") return false;
  const cands = candidatesOf(value);
  if (!cands || cands.length !== 1 || cands[0] === "empty" || cands[0].steps.length > 0) {
    return false;
  }
  const props = cands[0].literal.properties;
  if (props.length !== 1) return false;
  const only = props[0];
  if (ts.isPropertyAssignment(only) && propertyName(only.name) === "id") {
    return isCallerUserId(only.initializer, sessionFns);
  }
  if (ts.isShorthandPropertyAssignment(only) && only.name.text === "id") {
    return isCallerUserId(only.name, sessionFns);
  }
  return false;
}

/**
 * Whether a model call names its owner: the `where` of a read, update, delete
 * or upsert; the `data` of a create (every row of a createMany). The call's
 * argument object must be visible; a later spread the scan cannot see into
 * may replace the filter.
 */
function callIsScoped(
  call: ts.CallExpression,
  model: string,
  op: string,
  ctx: OwnerContext,
): boolean {
  const first = call.arguments[0];
  const cands = first ? candidatesOf(first) : null;
  if (!cands || cands.length !== 1 || cands[0] === "empty") return false;
  const create = CREATE_OPS.has(op);
  return finalKeysProve(cands[0], (key, value) => {
    if (create) return key === "data" && dataProvesOwner(ctx, value);
    // A row's own id only counts for a proven lookup of the caller's user row.
    return key === "where" &&
      (provesOwner(ctx, value, false) || isOwnUserRow(model, value, ctx.sessionFns));
  });
}

/**
 * Whether the data of a create names the new row's owner: an owner key of the
 * row itself, or `connect` to an owner relation (`user: { connect: { id } }`).
 * A nested write (`items: { create: [{ userId }] }`) settles the child rows,
 * not this one, so it never counts. Every row of a createMany must prove.
 */
function dataProvesOwner(ctx: OwnerContext, expr: ts.Expression, depth = 0): boolean {
  if (depth > 8) return false;
  const e = unwrap(expr);
  if (ts.isArrayLiteralExpression(e)) {
    return e.elements.length > 0 && e.elements.every((el) => dataProvesOwner(ctx, el, depth + 1));
  }
  const cands = candidatesOf(e);
  if (!cands || cands.length === 0) return false;
  return cands.every((c) => c !== "empty" && finalKeysProve(c, (key, value) => {
    if (OWNER_KEYS.has(key)) return isCallerValue(ctx, value);
    if (!OWNER_RELATIONS.has(key)) return false;
    const relations = candidatesOf(value);
    return !!relations?.length && relations.every((rel) =>
      rel !== "empty" && finalKeysProve(rel, (name, target) =>
        name === "connect" && provesOwner(ctx, target, true, depth + 1),
      ),
    );
  }));
}

/**
 * THE ONE OWNER of "which Prisma model operations does this route make".
 *
 * `<anything>.<model>.<op>(...)` with a schema model and a Prisma operation is
 * a model call. Every other use of the client (`prisma`, any name imported
 * from PRISMA_MODULE, or a `$transaction` callback's client) is an operation
 * the scan cannot tie to its filter: an alias (`const r = prisma.report`), a
 * dynamic index (`prisma[name]`), a destructure, an unknown member, or a
 * delegate handed to a helper. It is recorded as UNRESOLVED_OP, which no
 * settled class accepts. The bare client handed to a function is delegation to
 * lib/ (named limit 2).
 */
function modelFacts(
  sf: ts.SourceFile,
  delegates: ReadonlySet<string>,
  counts: ReadonlyMap<string, number>,
  helpers: ReadonlyMap<string, string>,
): { calls: CallFact[]; rawSql: boolean } {
  const calls: CallFact[] = [];
  const sessionFns = new Set<string>();
  for (const src of SESSION_SOURCES) {
    for (const module of src.modules) {
      for (const local of importedNames(sf, counts, module, new Set([src.name])).keys()) {
        sessionFns.add(local);
      }
    }
  }
  const ctx: OwnerContext = { sessionFns, helpers };
  let rawSql = false;
  // The client: `prisma` by name wherever it comes from (a wider net fails
  // closed), anything imported from PRISMA_MODULE, and $transaction clients.
  const roots = new Set<string>(["prisma"]);
  for (const stmt of sf.statements) {
    if (
      ts.isImportDeclaration(stmt) &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      stmt.moduleSpecifier.text === PRISMA_MODULE &&
      stmt.importClause?.namedBindings &&
      ts.isNamedImports(stmt.importClause.namedBindings)
    ) {
      for (const el of stmt.importClause.namedBindings.elements) roots.add(el.name.text);
    }
  }
  // This file's own functions: the client handed to one is followed, because
  // its parameter becomes a client name (lib/ functions are named limit 2).
  const localFns = new Map<string, ts.NodeArray<ts.ParameterDeclaration>>();
  const collectFns = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name) {
      localFns.set(node.name.text, node.parameters);
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      (ts.isArrowFunction(unwrap(node.initializer)) ||
        ts.isFunctionExpression(unwrap(node.initializer)))
    ) {
      localFns.set(
        node.name.text,
        (unwrap(node.initializer) as ts.ArrowFunction | ts.FunctionExpression).parameters,
      );
    }
    ts.forEachChild(node, collectFns);
  };
  collectFns(sf);
  const isRoot = (e: ts.Expression): boolean => {
    const u = unwrap(e);
    return ts.isIdentifier(u) && roots.has(u.text);
  };
  // Grow the client names to a fixed point: plain aliases of the client,
  // $transaction callback clients, and the parameters of local functions the
  // client is handed to.
  let grew = true;
  const addRoots = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      isRoot(node.initializer) &&
      !roots.has(node.name.text)
    ) {
      roots.add(node.name.text);
      grew = true;
    }
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      if (
        ts.isPropertyAccessExpression(callee) &&
        callee.name.text === "$transaction" &&
        isRoot(callee.expression)
      ) {
        for (const arg of node.arguments) {
          const fn = unwrap(arg);
          if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) {
            const p = fn.parameters[0];
            if (p && ts.isIdentifier(p.name) && !roots.has(p.name.text)) {
              roots.add(p.name.text);
              grew = true;
            }
          }
        }
      }
      const params = ts.isIdentifier(callee) ? localFns.get(callee.text) : undefined;
      if (params) {
        node.arguments.forEach((arg, i) => {
          const p = params[i];
          if (isRoot(arg) && p && !p.dotDotDotToken && ts.isIdentifier(p.name) && !roots.has(p.name.text)) {
            roots.add(p.name.text);
            grew = true;
          }
        });
      }
    }
    ts.forEachChild(node, addRoots);
  };
  while (grew) {
    grew = false;
    addRoots(sf);
  }

  const unresolved = (model: string, at: ts.Node): void => {
    calls.push({
      model,
      op: UNRESOLVED_OP,
      line: lineOf(sf, at),
      start: at.getStart(sf),
      end: at.getEnd(),
      scoped: false,
    });
  };

  // `(prisma as any).report` is still prisma.report: climb casts and parentheses.
  const climb = (node: ts.Expression): ts.Expression => {
    let self = node;
    while (
      (ts.isParenthesizedExpression(self.parent) ||
        ts.isAsExpression(self.parent) ||
        ts.isNonNullExpression(self.parent) ||
        ts.isSatisfiesExpression(self.parent)) &&
      self.parent.expression === self
    ) {
      self = self.parent;
    }
    return self;
  };

  const rootUse = (root: ts.Identifier): void => {
    const self = climb(root);
    const parent = self.parent;
    // The bare client handed to a function, directly or as a field of an
    // argument object: lib/ owns that scope (named limit 2). Handed to one of
    // this file's functions, it is followed through a plain parameter and is
    // unresolved otherwise (a rest or destructured parameter).
    const callee = (call: ts.CallExpression): ts.Expression => unwrap(call.expression);
    const local = (call: ts.CallExpression) => {
      const c = callee(call);
      return ts.isIdentifier(c) ? localFns.get(c.text) : undefined;
    };
    if (ts.isCallExpression(parent) && parent.arguments.some((a) => a === self)) {
      const params = local(parent);
      const p = params?.[parent.arguments.indexOf(self as ts.Expression)];
      if (params && !(p && !p.dotDotDotToken && ts.isIdentifier(p.name))) {
        unresolved(UNKNOWN_MODEL, self);
      }
      return;
    }
    if (
      (ts.isShorthandPropertyAssignment(parent) ||
        (ts.isPropertyAssignment(parent) && parent.initializer === self)) &&
      ts.isObjectLiteralExpression(parent.parent) &&
      ts.isCallExpression(climb(parent.parent).parent)
    ) {
      if (local(climb(parent.parent).parent as ts.CallExpression)) unresolved(UNKNOWN_MODEL, self);
      return;
    }
    // A plain alias of the client is itself a client name (see addRoots).
    if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name) && parent.initializer === self) {
      return;
    }
    // Probes that read no rows: `"chatMessage" in prisma`, `!prisma`,
    // `typeof prisma.estimate`.
    if (
      ts.isBinaryExpression(parent) &&
      parent.operatorToken.kind === ts.SyntaxKind.InKeyword &&
      parent.right === self
    ) {
      return;
    }
    if (
      ts.isPrefixUnaryExpression(parent) &&
      parent.operator === ts.SyntaxKind.ExclamationToken
    ) {
      return;
    }
    if (ts.isTypeOfExpression(parent)) return;
    if (
      ts.isPropertyAccessExpression(parent) &&
      parent.expression === self &&
      ts.isTypeOfExpression(climb(parent).parent)
    ) {
      return;
    }
    if (ts.isPropertyAccessExpression(parent) && parent.expression === self) {
      const member = parent.name.text;
      if (member.startsWith("$")) {
        if (!/^\$(transaction|(query|execute)Raw(Unsafe)?)$/.test(member)) {
          unresolved(UNKNOWN_MODEL, parent);
        }
        return;
      }
      if (!delegates.has(member)) {
        unresolved(UNKNOWN_MODEL, parent);
        return;
      }
      const delegate = climb(parent);
      const outer = delegate.parent;
      const called = ts.isPropertyAccessExpression(outer) ? climb(outer) : null;
      const direct =
        ts.isPropertyAccessExpression(outer) &&
        outer.expression === delegate &&
        PRISMA_OPS.has(outer.name.text) &&
        called !== null &&
        ts.isCallExpression(called.parent) &&
        called.parent.expression === called;
      if (!direct) unresolved(member, parent);
      return;
    }
    unresolved(UNKNOWN_MODEL, self);
  };

  // Follow array literals and .map calls, either inline or bound to a const.
  const knownOps = (expr: ts.Expression): boolean => {
    const init = ts.isIdentifier(expr) ? boundInit(expr) : expr;
    if (!init) return false;
    const value = unwrap(init);
    if (ts.isArrayLiteralExpression(value)) return true;
    if (!ts.isCallExpression(value)) return false;
    const callee = unwrap(value.expression);
    return ts.isPropertyAccessExpression(callee) && callee.name.text === "map";
  };

  const checkTransaction = (first: ts.Expression): void => {
    const arg = unwrap(first);
    const params = ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)
      ? arg.parameters
      : ts.isIdentifier(arg) ? localFns.get(arg.text) : undefined;
    if (params) {
      if (params[0] && !ts.isIdentifier(params[0].name)) unresolved(UNKNOWN_MODEL, arg);
    } else if (!knownOps(arg)) {
      unresolved(UNKNOWN_MODEL, arg);
    }
  };

  const RAW_NAME = /^\$(query|execute)Raw(Unsafe)?$/;
  const visit = (node: ts.Node): void => {
    // r3: any mention of a raw-SQL member (bound, destructured, aliased, indexed) is raw SQL.
    if (
      (ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
      RAW_NAME.test(node.text)
    ) {
      rawSql = true;
    }
    const callee = ts.isCallExpression(node) ? unwrap(node.expression) : null;
    if (ts.isCallExpression(node) && callee && ts.isPropertyAccessExpression(callee)) {
      const op = callee.name.text;
      const target = unwrap(callee.expression);
      if (op === "$transaction" && isRoot(target) && node.arguments[0]) {
        checkTransaction(node.arguments[0]);
      }
      if (
        PRISMA_OPS.has(op) &&
        ts.isPropertyAccessExpression(target) &&
        delegates.has(target.name.text)
      ) {
        const model = target.name.text;
        calls.push({
          model,
          op,
          line: lineOf(sf, node),
          start: node.getStart(sf),
          end: node.getEnd(),
          scoped: callIsScoped(node, model, op, ctx),
        });
      }
    } else if (ts.isIdentifier(node) && roots.has(node.text) && isValueReference(node)) {
      rootUse(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { calls, rawSql };
}

/** The reach helpers this route calls, as imported, unshadowed, from TENANCY_MODULE. */
function reachHelpersCalled(sf: ts.SourceFile, imported: ReadonlyMap<string, string>): string[] {
  const called = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      const name = ts.isIdentifier(callee) ? imported.get(callee.text) : undefined;
      if (name) called.add(name);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return [...called].sort();
}

/** D7: every path leaves by return or throw, and nothing on the way touches data. */
function exitsWithoutData(stmt: ts.Statement, touchesData: (node: ts.Node) => boolean): boolean {
  if (touchesData(stmt)) return false;
  if (ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt)) return true;
  if (ts.isBlock(stmt)) return stmt.statements.length > 0 && exitsWithoutData(stmt.statements[stmt.statements.length - 1], touchesData);
  if (ts.isIfStatement(stmt)) return !!stmt.elseStatement && exitsWithoutData(stmt.thenStatement, touchesData) && exitsWithoutData(stmt.elseStatement, touchesData);
  return false;
}

/**
 * THE ONE OWNER of the admin class. True only when every exported handler, at
 * its own statement level (a top-level try counts), declares
 * `const v = await verifyAdminFromDb(...)` - or that call wrapped in
 * verifyPlatformSupportOperator - both imported, unshadowed, from
 * ADMIN_MODULE, and then returns early on `v.response` before any Prisma use.
 */
function everyHandlerAdminGated(
  sf: ts.SourceFile,
  counts: ReadonlyMap<string, number>,
  methods: readonly string[],
  touchesData: (node: ts.Node) => boolean,
  strict = false,
): boolean {
  const admin = importedNames(sf, counts, ADMIN_MODULE, new Set(["verifyAdminFromDb"]));
  if (admin.size === 0 || methods.length === 0) return false;
  const wrappers = importedNames(
    sf,
    counts,
    ADMIN_MODULE,
    new Set(["verifyPlatformSupportOperator"]),
  );

  const gated = (body: ts.Block): boolean => {
    // Names holding the admin result: the call itself, the call wrapped in
    // verifyPlatformSupportOperator, or `a.response ? a : wrap(a)` over one.
    const gateVars = new Set<string>();
    const adminResult = (expr: ts.Expression): boolean => {
      const value = unwrap(expr);
      const awaited = ts.isAwaitExpression(value);
      const e = awaited ? unwrap(value.expression) : value;
      if (ts.isIdentifier(e)) return gateVars.has(e.text);
      if (ts.isConditionalExpression(e)) return adminResult(e.whenTrue) && adminResult(e.whenFalse);
      if (!ts.isCallExpression(e) || !ts.isIdentifier(e.expression)) return false;
      // r5: the admin check itself must be awaited (an un-awaited promise has no .response).
      if (admin.has(e.expression.text)) return awaited || !strict;
      return (
        wrappers.has(e.expression.text) && e.arguments.length > 0 && adminResult(e.arguments[0])
      );
    };
    // `v.response`, alone or as one side of `||`: true whenever the gate refused.
    const checksResponse = (cond: ts.Expression): boolean => {
      const c = unwrap(cond);
      if (ts.isBinaryExpression(c) && c.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
        return checksResponse(c.left) || checksResponse(c.right);
      }
      return (
        ts.isPropertyAccessExpression(c) &&
        ts.isIdentifier(c.expression) &&
        gateVars.has(c.expression.text) &&
        c.name.text === "response"
      );
    };
    const returnsEarly = (stmt: ts.Statement): boolean =>
      ts.isReturnStatement(stmt) ||
      ts.isThrowStatement(stmt) ||
      (ts.isBlock(stmt) &&
        stmt.statements.length > 0 &&
        returnsEarly(stmt.statements[stmt.statements.length - 1]));
    const tries = new Map<ts.Statement, ts.TryStatement[]>();
    const flatten = (stmts: readonly ts.Statement[], outer: ts.TryStatement[] = []): ts.Statement[] =>
      stmts.flatMap((s) => {
        if (ts.isTryStatement(s)) return flatten(s.tryBlock.statements, [...outer, s]);
        tries.set(s, outer);
        return [s];
      });

    for (const stmt of flatten(body.statements)) {
      if (
        ts.isIfStatement(stmt) &&
        !stmt.elseStatement &&
        checksResponse(stmt.expression) &&
        returnsEarly(stmt.thenStatement)
      ) {
        if (strict) {
          if (!exitsWithoutData(stmt.thenStatement, touchesData)) return false;
          for (const t of tries.get(stmt) ?? []) {
            if (t.catchClause && !exitsWithoutData(t.catchClause.block, touchesData)) return false;
            if (t.finallyBlock && touchesData(t.finallyBlock)) return false;
          }
        }
        return true;
      }
      if (touchesData(stmt)) return false;
      if (
        ts.isVariableStatement(stmt) &&
        (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0
      ) {
        for (const d of stmt.declarationList.declarations) {
          if (ts.isIdentifier(d.name) && d.initializer && adminResult(d.initializer)) {
            gateVars.add(d.name.text);
          }
        }
      }
    }
    return false;
  };

  return everyHandler(sf, methods, gated);
}

/** Resolve exported HTTP names separately from the local bindings they refer to. */
function everyHandler(
  sf: ts.SourceFile,
  methods: readonly string[],
  gated: (body: ts.Block) => boolean,
): boolean {
  if (!methods.length) return false;
  const bodies = new Map<string, ts.Block>();
  const aliases = new Map<string, string>();
  const exported = new Map<string, string>();
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
      bodies.set(stmt.name.text, stmt.body);
    } else if (ts.isVariableStatement(stmt)) {
      if (!(stmt.declarationList.flags & ts.NodeFlags.Const)) continue;
      for (const d of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || !d.initializer) continue;
        const init = unwrap(d.initializer);
        if ((ts.isArrowFunction(init) || ts.isFunctionExpression(init)) && ts.isBlock(init.body)) {
          bodies.set(d.name.text, init.body);
        } else if (ts.isIdentifier(init)) {
          aliases.set(d.name.text, init.text);
        }
      }
    } else if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly) {
      if (!stmt.exportClause) return false; // A star export may add unknown handlers.
      if (!ts.isNamedExports(stmt.exportClause)) continue;
      for (const el of stmt.exportClause.elements) {
        if (!methods.includes(el.name.text)) continue;
        if (stmt.moduleSpecifier || el.isTypeOnly) return false;
        exported.set(el.name.text, (el.propertyName ?? el.name).text);
      }
    }
  }
  return methods.every((method) => {
    let name = exported.get(method) ?? method;
    const seen = new Set<string>();
    for (let target = aliases.get(name); target !== undefined; target = aliases.get(name)) {
      if (seen.has(name)) return false;
      seen.add(name);
      name = target;
    }
    const body = bodies.get(name);
    return body !== undefined && gated(body);
  });
}

function everyHandlerTestGated(
  sf: ts.SourceFile,
  counts: ReadonlyMap<string, number>,
  methods: readonly string[],
  touchesData: (node: ts.Node) => boolean,
): boolean {
  const guards = importedNames(sf, counts, (spec) => spec.endsWith("_helpers"), new Set(["testHelpersBlocked"]));
  const comparison = (left: ts.Expression, right: ts.Expression): boolean => {
    const access = unwrap(left);
    const value = unwrap(right);
    if (!ts.isStringLiteral(value) || value.text !== "true") return false;
    if (!ts.isPropertyAccessExpression(access) && !ts.isElementAccessExpression(access)) return false;
    const key = ts.isPropertyAccessExpression(access) ? access.name.text
      : ts.isStringLiteral(access.argumentExpression) ? access.argumentExpression.text : null;
    const env = unwrap(access.expression);
    if (key !== "ALLOW_TEST_HELPERS" || !ts.isPropertyAccessExpression(env) || env.name.text !== "env") return false;
    const root = unwrap(env.expression);
    return ts.isIdentifier(root) && root.text === "process" && !counts.has(root.text) && !hasOptionalChain(access);
  };
  const blocked = (expr: ts.Expression): boolean => {
    const e = unwrap(expr);
    if (ts.isCallExpression(e) && !e.questionDotToken && e.arguments.length === 0) {
      const fn = unwrap(e.expression);
      return ts.isIdentifier(fn) && guards.has(fn.text);
    }
    if (!ts.isBinaryExpression(e)) return false;
    switch (e.operatorToken.kind) {
      case ts.SyntaxKind.BarBarToken:
        return blocked(e.left) || blocked(e.right);
      case ts.SyntaxKind.ExclamationEqualsToken:
      case ts.SyntaxKind.ExclamationEqualsEqualsToken:
        return comparison(e.left, e.right) || comparison(e.right, e.left);
      default:
        return false;
    }
  };
  return everyHandler(sf, methods, (body) => {
    for (const stmt of body.statements) {
      if (ts.isIfStatement(stmt) && blocked(stmt.expression)) {
        if (exitsWithoutData(stmt.thenStatement, touchesData)) return true;
      }
      if (touchesData(stmt)) return false;
    }
    return false;
  });
}

/** Keep every declaration of a name, including nested ones. Imports stay outside the scan. */
function localDataReferences(sf: ts.SourceFile, direct: (node: ts.Node) => boolean) {
  const functions = new Map<string, ts.Node[]>();
  const containers = new Map<string, ts.Node[]>();
  const add = (map: Map<string, ts.Node[]>, name: string, node: ts.Node): void => {
    const entries = map.get(name) ?? [];
    entries.push(node);
    map.set(name, entries);
  };
  const collect = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      add(functions, node.name.text, node.body);
    } else if (ts.isClassDeclaration(node) && node.name) {
      add(containers, node.name.text, node);
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrap(node.initializer);
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        add(functions, node.name.text, init.body);
      } else if (ts.isObjectLiteralExpression(init) || ts.isClassExpression(init) || ts.isNewExpression(init)) {
        add(containers, node.name.text, init);
      }
    }
    ts.forEachChild(node, collect);
  };
  collect(sf);

  return (range: ts.Node): boolean => {
    const visiting = new Set<ts.Node>();
    const reaches = (node: ts.Node, depth: number): boolean => {
      if (visiting.has(node)) return false;
      if (depth >= 8 || direct(node)) return true;
      visiting.add(node);
      const visit = (n: ts.Node): boolean => {
        if (ts.isIdentifier(n) && isValueReference(n)) {
          if (functions.get(n.text)?.some((body) => reaches(body, depth + 1))) return true;
          // Any method can touch data. For a stored instance follow its initializer to the class.
          const ref = climbUp(n);
          const parent = ref.parent;
          if ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent) ||
              ts.isNewExpression(parent)) && parent.expression === ref &&
              containers.get(n.text)?.some((obj) => reaches(obj, depth + 1))) return true;
        }
        return ts.forEachChild(n, (child) => visit(child) || undefined) ?? false;
      };
      const result = visit(node);
      visiting.delete(node);
      return result;
    };
    return reaches(range, 0);
  };
}

/** D6: packages shown not to reach stored data. Anything else a route loads counts as a data client. */
export const PURE_PACKAGES: ReadonlySet<string> = new Set([
  "next/server", "next-auth", "zod", "openai", "pdf-parse",
  "path", "node:path", "crypto", "node:crypto", "module", "node:module",
]);
/** D6: in-repo modules that hand a raw non-Prisma client back to the route (named limit NL6). */
export const DATA_CLIENT_MODULES: ReadonlySet<string> = new Set(["@/lib/supabase", "@/lib/supabase-server"]);

interface DataClient {
  module: string;
  line: number;
}

function modulePure(spec: string): boolean {
  if (spec.startsWith("@/") || spec.startsWith("./") || spec.startsWith("../")) return !DATA_CLIENT_MODULES.has(spec);
  return PURE_PACKAGES.has(spec);
}

/** D6: every module the file loads that is not shown pure, and every load whose specifier is not a literal. */
function dataClientsOf(sf: ts.SourceFile): DataClient[] {
  const clients: DataClient[] = [];
  const lineOf = (node: ts.Node): number => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const checkSpec = (spec: string, node: ts.Node): void => {
    if (!modulePure(spec)) clients.push({ module: spec, line: lineOf(node) });
  };
  const loaders = new Set<string>(["require"]);
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const clause = stmt.importClause;
      const named = clause?.namedBindings && ts.isNamedImports(clause.namedBindings) ? clause.namedBindings.elements : null;
      const typeOnly = clause?.isTypeOnly || (!!clause && !clause.name && !!named && named.length > 0 && named.every((el) => el.isTypeOnly));
      if (!typeOnly) checkSpec(stmt.moduleSpecifier.text, stmt);
    } else if (ts.isImportEqualsDeclaration(stmt) && !stmt.isTypeOnly) {
      const ref = stmt.moduleReference;
      if (ts.isExternalModuleReference(ref) && ts.isStringLiteral(ref.expression)) checkSpec(ref.expression.text, stmt);
      else if (ts.isExternalModuleReference(ref)) clients.push({ module: "dynamic", line: lineOf(stmt) });
    } else if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
      checkSpec(stmt.moduleSpecifier.text, stmt);
    }
  }
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrap(node.initializer);
      if (ts.isCallExpression(init) && ts.isIdentifier(unwrap(init.expression)) && (unwrap(init.expression) as ts.Identifier).text === "createRequire") {
        loaders.add(node.name.text);
      }
    }
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isLoad = isDynamicImport || (ts.isIdentifier(callee) && loaders.has(callee.text));
      if (isLoad) {
        const arg = node.arguments[0];
        if (!arg || !ts.isStringLiteralLike(arg)) clients.push({ module: "dynamic", line: lineOf(node) });
        else checkSpec(arg.text, node);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return clients;
}

const clientUnscoped = (clients: readonly DataClient[]): UnscopedCall[] =>
  clients.map((c) => ({ call: `client:${c.module}`, line: c.line }));

export function scanRoute(source: string, delegates: ReadonlySet<string>): RouteFacts {
  const sf = ts.createSourceFile("route.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  return scanSourceFile(sf, delegates);
}

function scanSourceFile(sf: ts.SourceFile, delegates: ReadonlySet<string>): RouteFacts {
  const counts = declarationCounts(sf);
  const helpers = importedNames(sf, counts, TENANCY_MODULE, REACH_HELPERS);
  const { calls, rawSql } = modelFacts(sf, delegates, counts, helpers);
  const methods = methodsOf(sf);

  const isRaw = (node: ts.Node): boolean =>
    (ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      /^\$(query|execute)Raw(Unsafe)?$/.test(node.expression.name.text)) ||
    (ts.isTaggedTemplateExpression(node) &&
      ts.isPropertyAccessExpression(node.tag) &&
      /^\$(query|execute)Raw$/.test(node.tag.name.text)) ||
    (ts.forEachChild(node, (child) => (isRaw(child) ? true : undefined)) ?? false);
  const touchesData = localDataReferences(sf, (node) => {
    const start = node.getStart(sf);
    const end = node.getEnd();
    return calls.some((c) => c.start >= start && c.end <= end) || (rawSql && isRaw(node));
  });
  return {
    methods,
    calls,
    rawSql,
    dataClients: dataClientsOf(sf),
    helpers: reachHelpersCalled(sf, helpers),
    adminGated: everyHandlerAdminGated(sf, counts, methods, touchesData),
    adminStrict: everyHandlerAdminGated(sf, counts, methods, touchesData, true),
    testHelperGated: sf.fileName.startsWith("app/api/test/") &&
      everyHandlerTestGated(sf, counts, methods, touchesData),
  };
}

const GATE_NAMES: ReadonlySet<string> = new Set([
  "getServerSession",
  "verifyAdminFromDb",
  "requireOwner",
  "requireClientAuth",
  "getApiSession",
]);

const calleeName = (call: ts.CallExpression): string | null => {
  const c = unwrap(call.expression);
  if (ts.isIdentifier(c)) return c.text;
  if (ts.isPropertyAccessExpression(c)) return c.name.text;
  return null;
};

/** Nearest enclosing function-like node, or null at module level. */
const enclosingFn = (node: ts.Node): ts.FunctionLikeDeclaration | null => {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (ts.isFunctionLike(cur) && (cur as ts.FunctionLikeDeclaration).body) return cur as ts.FunctionLikeDeclaration;
  }
  return null;
};

/** The name a function is known by: its declaration name or the const it initialises. */
const fnName = (fn: ts.FunctionLikeDeclaration): string | null => {
  if ((ts.isFunctionDeclaration(fn) || ts.isFunctionExpression(fn)) && fn.name) return fn.name.text;
  const p = climbUp(fn).parent;
  if (p && ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text;
  return null;
};

const climbUp = (node: ts.Node): ts.Node => {
  let cur = node;
  while (
    cur.parent &&
    (ts.isParenthesizedExpression(cur.parent) ||
      ts.isAsExpression(cur.parent) ||
      ts.isNonNullExpression(cur.parent) ||
      ts.isSatisfiesExpression(cur.parent) ||
      ts.isAwaitExpression(cur.parent))
  ) {
    cur = cur.parent;
  }
  return cur;
};

/** Exported HTTP handler names and the local names they export. */
function entryInfo(sf: ts.SourceFile): { entryNames: Set<string>; entryInits: ts.Node[] } {
  const entryNames = new Set<string>();
  const entryInits: ts.Node[] = [];
  for (const stmt of sf.statements) {
    const exported =
      ts.canHaveModifiers(stmt) && ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (ts.isFunctionDeclaration(stmt) && exported && stmt.name && HTTP_METHODS.includes(stmt.name.text)) {
      entryNames.add(stmt.name.text);
    } else if (ts.isVariableStatement(stmt) && exported) {
      for (const d of stmt.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && HTTP_METHODS.includes(d.name.text) && d.initializer) {
          entryInits.push(d.initializer);
          const u = unwrap(d.initializer);
          if (ts.isIdentifier(u)) entryNames.add(u.text);
        }
      }
    } else if (ts.isExportDeclaration(stmt) && !stmt.moduleSpecifier && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements) {
        if (HTTP_METHODS.includes(el.name.text)) entryNames.add((el.propertyName ?? el.name).text);
      }
    }
  }
  return { entryNames, entryInits };
}

/** Value references to `name` outside the subtree `inside`. */
function referencedOutside(sf: ts.SourceFile, name: string, inside: ts.Node): ts.Identifier[] {
  const out: ts.Identifier[] = [];
  const visit = (n: ts.Node): void => {
    if (n === inside) return;
    if (ts.isIdentifier(n) && n.text === name && isValueReference(n)) out.push(n);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** Does a function run on a request: an exported handler, or a local function referenced elsewhere. */
function fnIsLive(sf: ts.SourceFile, fn: ts.FunctionLikeDeclaration, info: ReturnType<typeof entryInfo>, depth = 0): boolean {
  if (depth > 6) return false;
  if (info.entryInits.some((init) => fn.pos >= init.pos && fn.end <= init.end)) return true;
  const name = fnName(fn);
  if (name && info.entryNames.has(name)) return true;
  if (name) {
    return referencedOutside(sf, name, fn).some((ref) => {
      const caller = enclosingFn(ref);
      return caller !== null && fnIsLive(sf, caller, info, depth + 1);
    });
  }
  // An anonymous callback: assume it runs when its enclosing function runs.
  const outer = enclosingFn(fn);
  return outer !== null && fnIsLive(sf, outer, info, depth + 1);
}

/** True when the statement (not counting nested functions) can return or throw. */
function exits(node: ts.Node): boolean {
  if (ts.isReturnStatement(node) || ts.isThrowStatement(node)) return true;
  if (ts.isFunctionLike(node)) return false;
  return ts.forEachChild(node, (c) => (exits(c) ? true : undefined)) ?? false;
}

function refsAny(node: ts.Node, names: ReadonlySet<string>): boolean {
  if (ts.isIdentifier(node) && names.has(node.text) && isValueReference(node)) return true;
  if (ts.isFunctionLike(node)) return false;
  return ts.forEachChild(node, (c) => (refsAny(c, names) ? true : undefined)) ?? false;
}

const bindingNames = (n: ts.BindingName, out: Set<string>): void => {
  if (ts.isIdentifier(n)) out.add(n.text);
  else for (const el of n.elements) if (!ts.isOmittedExpression(el)) bindingNames(el.name, out);
};

/** Does the result of `call` decide an early return (transitively through derived names and local functions)? */
function controlsEarlyReturn(sf: ts.SourceFile, call: ts.Expression, depth = 0): boolean {
  if (depth > 4) return false;
  const fn = enclosingFn(call);
  const body: ts.Node = fn?.body ?? sf;
  const top = climbUp(call);
  // Directly inside an if condition.
  for (let cur: ts.Node = top; cur.parent && cur !== body; cur = cur.parent) {
    if (ts.isFunctionLike(cur)) break;
    if (ts.isIfStatement(cur.parent) && cur.parent.expression === cur && exits(cur.parent.thenStatement)) return true;
  }
  const names = new Set<string>();
  const p = top.parent;
  if (p && ts.isVariableDeclaration(p) && p.initializer === top) bindingNames(p.name, names);
  else if (p && ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.right === top && ts.isIdentifier(unwrap(p.left))) {
    names.add((unwrap(p.left) as ts.Identifier).text);
  }
  const returned: boolean = !!p && (ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === top));
  // Grow to names derived from the result inside the same function.
  let grew = names.size > 0;
  while (grew) {
    grew = false;
    const visit = (n: ts.Node): void => {
      if (n !== body && ts.isFunctionLike(n)) return;
      if (ts.isVariableDeclaration(n) && n.initializer && refsAny(n.initializer, names)) {
        const before = names.size;
        bindingNames(n.name, names);
        if (names.size > before) grew = true;
      }
      ts.forEachChild(n, visit);
    };
    visit(body);
  }
  let returnsResult = returned;
  let controls = false;
  const scan = (n: ts.Node): void => {
    if (controls) return;
    if (n !== body && ts.isFunctionLike(n)) return;
    if (ts.isIfStatement(n) && n.pos >= top.pos && names.size > 0 && refsAny(n.expression, names) && exits(n.thenStatement)) controls = true;
    if (ts.isReturnStatement(n) && n.expression && names.size > 0 && refsAny(n.expression, names)) returnsResult = true;
    ts.forEachChild(n, scan);
  };
  scan(body);
  if (controls) return true;
  // The gate's result is handed back by a local function: follow its callers.
  if (returnsResult && fn) {
    const name = fnName(fn);
    if (name) {
      for (const r of referencedOutside(sf, name, fn)) {
        const c = r.parent;
        if (ts.isCallExpression(c) && unwrap(c.expression) === r && controlsEarlyReturn(sf, c, depth + 1)) return true;
      }
    }
  }
  return false;
}

/** r6: a real, live gate call whose result controls an early return, read from stripped source. */
function liveGate(file: string, raw: string, sf: ts.SourceFile): boolean {
  if (REVIEWED_ROUTE_GATES.has(file)) return isGated(file, raw);
  const info = entryInfo(sf);
  let ok = false;
  const visit = (n: ts.Node): void => {
    if (ok) return;
    if (ts.isCallExpression(n)) {
      const name = calleeName(n);
      if (name && GATE_NAMES.has(name)) {
        const fn = enclosingFn(n);
        if (fn && fnIsLive(sf, fn, info) && controlsEarlyReturn(sf, n)) ok = true;
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return ok;
}

const SIG_CALL = /^(timingSafeEqual|constructEvent(Async)?|verifyCronAuth|verify\w*Signature\w*|verify\w*Webhook\w*|verify)$/;

/** r7: a path-only class needs a real signature/secret check call (comment-free source). */
function hasSignatureCall(sf: ts.SourceFile): boolean {
  let ok = false;
  const visit = (n: ts.Node): void => {
    if (ok) return;
    if (ts.isCallExpression(n)) {
      const name = calleeName(n);
      if (name && SIG_CALL.test(name)) ok = true;
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return ok;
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
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX
    : file.endsWith(".jsx") ? ts.ScriptKind.JSX
    : /\.[mc]?js$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, stripComments(raw), ts.ScriptTarget.Latest, true, kind);
  const facts = scanSourceFile(sf, delegates);
  const tenantCalls = facts.calls.filter((c) => !NON_TENANT_MODELS.has(c.model));
  const base = {
    route: file,
    methods: facts.methods,
    models: [...new Set(facts.calls.map((c) => c.model))].filter((m) => m !== UNKNOWN_MODEL).sort(),
    helpers: facts.helpers,
  };
  const done = (cls: RouteClass): RouteRecord => ({ ...base, class: cls });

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

  const unscoped = toUnscoped(tenantCalls.filter((c) => !c.scoped));
  const pathClass = (cls: "cron-secret" | "webhook" | "internal-bearer"): RouteRecord =>
    hasSignatureCall(sf) ? done(cls) : reviewOrOpen(unscoped);

  // Only the auth framework is exempt by path alone.
  if (file.startsWith("app/api/auth/")) return done("auth-framework");
  if (file.startsWith("app/api/cron/")) return pathClass("cron-secret");
  if (file.startsWith("app/api/webhooks/")) return pathClass("webhook");
  if (file.startsWith("app/api/internal/")) return pathClass("internal-bearer");
  if (isPrefixMatch(file, EXEMPT_ROUTE_PREFIXES)) return pathClass("internal-bearer");
  if (facts.testHelperGated) {
    return done("test-helper");
  }

  const gated = liveGate(file, raw, sf);
  // A public or capability-token route with no session: its only proof of who
  // is calling is the token it was given, so any tenant data it touches needs a
  // person to confirm the token confines it. A route under a public prefix that
  // DOES authenticate a session is judged as an ordinary route below.
  if (isPublicTokenRoute(file) && !gated) {
    if (tenantCalls.length === 0 && !facts.rawSql) return done("public-token");
    return reviewOrOpen(toUnscoped(tenantCalls));
  }

  if (!gated) return done("no-gate");
  // A strict admin gate covers raw SQL. A weaker admin gate needs a person
  // even when the route would otherwise qualify for a settled class.
  if (facts.adminStrict) return done("admin");
  if (facts.adminGated) return reviewOrOpen(unscoped);
  if (facts.rawSql) return reviewOrOpen(unscoped);
  if (tenantCalls.some((c) => c.op === UNRESOLVED_OP)) return reviewOrOpen(unscoped);
  if (facts.helpers.length > 0) return done("reach-helper");
  if (facts.calls.length === 0) return facts.dataClients.length === 0 ? done("no-data") : reviewOrOpen(clientUnscoped(facts.dataClients));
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

// ---------------------------------------------------------------------------
// Pending-review list (founder decision 17/12/2026): routes the classifier
// cannot prove, recorded with a ticket and pinned to their bytes, plus reviews
// the classifier now makes redundant. The list only shrinks. This is the one
// owner of the rule; the guard test and the CLI both call pendingProblems.
// ---------------------------------------------------------------------------

export interface PendingNeedsReview {
  /** routeSha256 of the route source when it was listed. */
  sha256: string;
  ticket: string;
  reason: string;
}

export interface PendingRedundantReview {
  ticket: string;
  reason: string;
}

export interface PendingFile {
  about: string;
  needsReview: Record<string, PendingNeedsReview>;
  redundantReviews: Record<string, PendingRedundantReview>;
}

export const PENDING_FILE = path.join("docs", "security", "route-tenancy-pending.json");

/** Classes in which the classifier itself proves a route, so a person's review of it is redundant. */
export const REDUNDANT_REVIEW_CLASSES: readonly RouteClass[] = ["reach-helper", "scoped"];

const TICKET_RE = /^RA-\d+$/;
const SHA_RE = /^[0-9a-f]{64}$/;

function sortedByKey<T>(record: Record<string, T>): Record<string, T> {
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((k) => [k, record[k]]),
  );
}

/** The exact text of the pending file. One writer, one format (keys sorted). */
export function serialisePending(pending: PendingFile): string {
  const out = {
    about: pending.about,
    needsReview: sortedByKey(pending.needsReview),
    redundantReviews: sortedByKey(pending.redundantReviews),
  };
  return `${JSON.stringify(out, null, 2)}\n`;
}

function exactKeys(where: string, value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${where}: must be an object`);
  }
  const obj = value as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (!keys.includes(k)) throw new Error(`${where}: unknown key "${k}"`);
  }
  for (const k of keys) {
    if (!(k in obj)) throw new Error(`${where}: missing key "${k}"`);
  }
  return obj;
}

function plainObject(where: string, value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${where}: must be an object`);
  }
  return value as Record<string, unknown>;
}

function stringField(where: string, obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  if (typeof v !== "string" || v.trim() === "") {
    throw new Error(`${where}: "${key}" must be a non-empty string`);
  }
  return v;
}

function ticketField(where: string, obj: Record<string, unknown>): string {
  const ticket = stringField(where, obj, "ticket");
  if (!TICKET_RE.test(ticket)) throw new Error(`${where}: ticket "${ticket}" is not RA-NNNN`);
  return ticket;
}

/**
 * Parse and validate the pending file's text. Throws on unknown or missing keys,
 * a sha256 that is not 64 lowercase hex, a ticket not like RA-123, and on text
 * that is not the canonical serialisation (unsorted or duplicate keys).
 */
export function parsePending(text: string): PendingFile {
  const top = exactKeys("pending", JSON.parse(text), ["about", "needsReview", "redundantReviews"]);
  const about = stringField("pending", top, "about");
  const needsReview: Record<string, PendingNeedsReview> = {};
  for (const [route, raw] of Object.entries(plainObject("needsReview", top.needsReview))) {
    const where = `needsReview["${route}"]`;
    const e = exactKeys(where, raw, ["sha256", "ticket", "reason"]);
    const sha256 = stringField(where, e, "sha256");
    if (!SHA_RE.test(sha256)) throw new Error(`${where}: sha256 is not 64 lowercase hex`);
    needsReview[route] = { sha256, ticket: ticketField(where, e), reason: stringField(where, e, "reason") };
  }
  const redundantReviews: Record<string, PendingRedundantReview> = {};
  for (const [route, raw] of Object.entries(plainObject("redundantReviews", top.redundantReviews))) {
    const where = `redundantReviews["${route}"]`;
    const e = exactKeys(where, raw, ["ticket", "reason"]);
    redundantReviews[route] = { ticket: ticketField(where, e), reason: stringField(where, e, "reason") };
  }
  const pending: PendingFile = { about, needsReview, redundantReviews };
  if (serialisePending(pending) !== text) {
    throw new Error(
      "pending: file is not in canonical form (keys sorted, no duplicate keys, 2-space JSON)",
    );
  }
  return pending;
}

export function readPending(root: string): PendingFile {
  return parsePending(readFileSync(path.join(root, PENDING_FILE), "utf8"));
}

/**
 * Current routeSha256 of each named route, or undefined when the file is gone:
 * the bytes pendingProblems compares each pinned sha256 against.
 */
export function currentRouteShas(
  root: string,
  routes: Iterable<string>,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const route of routes) {
    let source: string | undefined;
    try {
      source = readFileSync(path.join(root, route), "utf8");
    } catch {
      source = undefined;
    }
    out[route] = source === undefined ? undefined : routeSha256(source);
  }
  return out;
}

// Founder ruling of 17/12/2026 (RA-9119) plus the three D6 routes (RA-9180).
// Keep pins independent of the pending file so moving a pin cannot authorise new bytes.
export const PENDING_BASELINE: {
  needsReview: Readonly<Record<string, string>>;
  redundantReviews: readonly string[];
} = {
  needsReview: {
    "app/api/addons/catalog/route.ts": "ab6357b11d924568c24a3ee2f1e1767acdf92404868e72f789294cd34435f101",
    "app/api/addons/checkout/route.ts": "887edb19aafeb8c582ecd7427b91f84d3acd309732d275e0d9a78a9ecec71e3f",
    "app/api/admin/seed-demo/route.ts": "dbd0395a2d22376f9dfd02c8d382f336a496b9dcaf7272ccca406099deeaf5c5",
    "app/api/agents/workflows/[id]/route.ts": "9129126245d730479e3a36b662643cc3a4267c59ca0cbba986074214891ef352",
    "app/api/agents/workflows/route.ts": "6d579f5bc54eac2deae361cb4245cd71622d734914819e9a3679aa13d3193ff2",
    "app/api/ascora/pricing-database/route.ts": "f56d3d1fe2642a75ed183e95eb6befec90505019ce16abcf81f989b603c9367c",
    "app/api/authority-forms/route.ts": "9372c699de384a1fcd3257e8dc891e2f6a85483666bc58284ba848d3afe95a29",
    "app/api/billing/connect/onboard/route.ts": "470c9f6dbd3aa234aec41604ee4906ee5ece60e6d91707ec2c4245751e665643",
    "app/api/check-active-subscription/route.ts": "1fa3626fbc3b8c546ca6028354adfe612da045266e88ec0ac2f69686ec6f3585",
    "app/api/claims/templates/route.ts": "75ad3e95834920f6a9e779fe733c8e0bae288e801d1cc2c6f2caa478f97c6844",
    "app/api/create-checkout-session/route.ts": "b4e4eadbb39641d4f4fee59620668c6bb07bf2f0540e2291e99cb92c10fe0b60",
    "app/api/feedback/route.ts": "e6e4274d4a30ee661d06f279b4711897ade18cb2471f01dacfccdeb549317ba0",
    "app/api/form-templates/[id]/route.ts": "cbf7404d531910612aef739ff537ddf380cbf6727ceeb2c285ae1bee470c491a",
    "app/api/form-templates/route.ts": "0d8722d39d8ab25775e531c2548cdcf90224941f9f7387b0588be73c2ec4e6e3",
    "app/api/health/route.ts": "4fbd1f2634b4deda921b48ae96e41fe2a55db9e03e877181e0d16636df6b568c",
    "app/api/inspections/[id]/evidence/promote-client/route.ts": "ea1bc512621515aa791ee8a2009bff83a6b4fcd0422a8bb9142f5d197ad39b0a",
    "app/api/inspections/[id]/photos/[photoId]/classification-review/route.ts": "1b9b53092bc09939f4a67dbdf3113ba419d515e39853ee46f55f358ade55b9e0",
    "app/api/inspections/[id]/room-observations/route.ts": "6f7d685c26405245aca1def797e508a5b371cc82581f7b3cd27cc78c33d2e805",
    "app/api/inspections/intake/settings/route.ts": "25e31498264db7f3af0dc2dd3bfb6f875dec3abc428f72308dbde2ae71083df4",
    "app/api/insurer-profiles/[id]/route.ts": "c6b93bbbc2ae491174d2b5bb3f57bead444bbf5550bb5be73646c08c91671a0c",
    "app/api/insurer-profiles/route.ts": "fc76ba24814b1694fdef37d72fca048f8ea3083aebb4eeb23b675e62bb43b53d",
    "app/api/integrations/route.ts": "64673040f9f94fc5293a5af6e272470a08ec7b95c3f418b0d9db4780488536c8",
    "app/api/integrations/sync-errors/route.ts": "abac01a5d8beeb32f727fb66392724d086730a6b508bdcc1ad1db4904ae7ea39",
    "app/api/live-teacher/audit/[sessionId]/route.ts": "3c39667bd3f14109988aec19bc8aae32bbb6c08bd8b3ccc47975d2e8c9070873",
    "app/api/live-teacher/hazard/confirm/route.ts": "c0d5ca9ecb78bac773ea8a7be60c0b9d06bd35c4557e377fc640c157af663024",
    "app/api/live-teacher/turn/route.ts": "feb16c13b77c6a7bb0a308411fed899295e3563d04fdd30a76a380b79d22c383",
    "app/api/live-teacher/utterance/override/route.ts": "e9a5412378141b2b30bec4765644bc86375ee06daecea75c9ce7891726d46229",
    "app/api/media/[id]/seo/route.ts": "5c6714e48d131d93f9da1149fdf09a59f89dbbe2edd4821b517488d7592d0905",
    "app/api/media/route.ts": "ed44747f9f5c9b96f39c93c293e0544a08826900368d7597a0d815b91d890ee9",
    "app/api/media/stats/route.ts": "ad5f0cade37e2553186097283869f1d76c2aca7b636ff87600b99062f9cf2f22",
    "app/api/mobile/beta-signup/route.ts": "b7d270ac9e10c01a2e456432060a06baefd218038a76b67e09d08c43e542640d",
    "app/api/onboarding/first-run/route.ts": "7182bb3c80834333085cb25734e86eb22359d6b554106b65d587af149982a8c2",
    "app/api/pilot/observations/route.ts": "f03929ed7be09b719de43a61a7350e8087903a161301ebe3d0b00e12e6eb835c",
    "app/api/pilot/survey-status/route.ts": "4018d4ed46ccadf1ecb2e8f3ebd0f8a8def0e0f7f7db24eeaa19a57436105f32",
    "app/api/pricing-config/route.ts": "33fb65dfa8ca7ac969515b296296c9843b94fca5caa3598b403e0a2a642ec8f2",
    "app/api/reports/bulk-delete/route.ts": "0464e33ebcaa3dcc7123a02b624900b724eca3d07807554316b72bf8f4acdc0c",
    "app/api/reports/generate-enhanced/route.ts": "cc70a639510e8d49bd262bc91a36fff4bce4d89955a65f5594f1a22c4fb342b1",
    "app/api/setup/hydrate/stream/route.ts": "d70c6a757c1678c6e288dc7d00a177b4cdbbdee4e2bac4f7fa08d3cdc31961fc",
    "app/api/setup/pricing/route.ts": "a82ee811c30430d247274739e34e1a9991c30351290b383a987750d03774b58d",
    "app/api/storage/restore/[jobId]/retry/route.ts": "24a7aa3c4c1cc846560215e23213f2f3a501b78bc29b69abf48317ca8df9c83c",
    "app/api/storage/restore/route.ts": "0d422d9bd1c9f2d74376c742850a0f7d7a2fce26bbe510a4f190e6246d070ac6",
    "app/api/support/tickets/mine/route.ts": "b48984836e732df45202078e18059327e15925de32e18271f984d27e58f3f4ba",
    "app/api/support/tickets/route.ts": "1ad9003f1899e025d259eb573fb27c66e86ac47ca54c4fb4ba14f767834093dd",
    "app/api/team/activity/route.ts": "e2b25e1200b4688910ff52d85eb8ada733a4cd2b7ce53fd1379a284a5ae33c8e",
    "app/api/team/training-records/[id]/route.ts": "8fe1ea20b27905e5285795afcfbeac665d678ba9663187bb31fd19d43dbc3d97",
    "app/api/user/profile/route.ts": "03781d05685ed50af175f2cfb8a9a024b13331b922b14f8cc91c26a1bb3cf405",
    "app/api/video/analytics/route.ts": "999c989b27909759be9c8c415716caab4a7cad86963f2b88dc91a9455ba357b4",
    "app/api/video/engagement/route.ts": "9340887274e968002f3766fd9de9511958779f09e8cef012025c65e152136cba",
    "app/api/webhooks/logs/[id]/retry/route.ts": "b8cdf4a06b3e983158275b7146ab9c4abf3b8c522cba3605b5673ae1ed55db26",
    "app/api/webhooks/logs/route.ts": "2900cc6567a1abc3124bc2099919a993bbc36d6d79d734104372c14b244d77b9",
  },
  redundantReviews: [
    "app/api/analytics/dashboard-stats/route.ts",
    "app/api/dashboard/home-counts/route.ts",
    "app/api/dashboard/stats/route.ts",
    "app/api/invoices/analytics/route.ts",
  ],
};

/**
 * Everything wrong with the inventory against the pending list; empty when clean.
 * `shas` holds each listed route's current routeSha256 (see currentRouteShas);
 * a listed route with no sha supplied is a problem, never a skip.
 */
export function pendingProblems(
  inventory: Inventory,
  reviews: Record<string, RouteReview>,
  pending: PendingFile,
  shas: Record<string, string | undefined>,
  baseline = PENDING_BASELINE,
): string[] {
  const problems: string[] = [];
  const byRoute = new Map(inventory.routes.map((r) => [r.route, r]));
  const listed = (record: Record<string, unknown>, route: string): boolean =>
    Object.prototype.hasOwnProperty.call(record, route);

  // a. a gap route the list does not name
  for (const r of inventory.routes) {
    if (FAILING_CLASSES.includes(r.class) && !listed(pending.needsReview, r.route)) {
      problems.push(`unlisted gap: ${r.route} is ${r.class} and not in the pending list`);
    }
  }
  for (const [route, entry] of Object.entries(pending.needsReview)) {
    const record = byRoute.get(route);
    // b. resolved: the list only shrinks
    if (!record) {
      problems.push(`resolved: ${route} no longer exists; remove it from needsReview`);
      continue;
    }
    if (!FAILING_CLASSES.includes(record.class)) {
      problems.push(`resolved: ${route} is now ${record.class}; remove it from needsReview`);
      continue;
    }
    // c. the route changed while it waited for a person
    const current = shas[route];
    if (current === undefined) {
      problems.push(`sha: no current sha256 supplied for listed route ${route}`);
    } else if (current !== entry.sha256) {
      problems.push(
        `sha: ${route} changed since it was listed (${entry.ticket}); a person must read it again`,
      );
    }
  }

  // d. a stale review the list does not name as redundant
  const stale = new Set(staleReviews(inventory, reviews));
  for (const route of stale) {
    if (!listed(pending.redundantReviews, route)) {
      problems.push(`stale review: ${route} is not in redundantReviews`);
    }
  }
  // e. a listed redundant review that stopped being redundant
  for (const route of Object.keys(pending.redundantReviews)) {
    const record = byRoute.get(route);
    if (!listed(reviews, route)) {
      problems.push(`redundant: ${route} has no review in the reviews file; remove it from redundantReviews`);
    } else if (!stale.has(route)) {
      problems.push(`redundant: ${route} is no longer a stale review; remove it from redundantReviews`);
    } else if (!record || !REDUNDANT_REVIEW_CLASSES.includes(record.class)) {
      problems.push(
        `redundant: ${route} is ${record ? record.class : "gone"}, not proved by the classifier; its review is not redundant`,
      );
    }
  }

  // f. Neither section can grow beyond its approved keys.
  // g. Check the approved pin even if the current bytes match the pending file.
  for (const [route, entry] of Object.entries(pending.needsReview)) {
    if (!listed(baseline.needsReview, route)) {
      problems.push(`outside baseline: needsReview ${route}`);
    } else if (entry.sha256 !== baseline.needsReview[route]) {
      problems.push(`sha: ${route} was re-pinned without a person's review`);
    }
  }
  for (const route of Object.keys(pending.redundantReviews)) {
    if (!baseline.redundantReviews.includes(route)) {
      problems.push(`outside baseline: redundantReviews ${route}`);
    }
  }
  return problems;
}
