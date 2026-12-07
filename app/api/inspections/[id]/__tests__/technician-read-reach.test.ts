/**
 * Read reach for every GET under `app/api/inspections/[id]/` (D-023, RA-8734).
 *
 * D-023 lets everyone in a business SEE the business's jobs; D-028 lets the
 * assigned technician write field data. Both were fixed one route at a time,
 * six times (RA-7582, RA-7641, RA-7769, RA-7755, RA-8531, RA-8724), and each
 * time the guard was a hand-typed list of route files. A route nobody added to
 * the list was never checked, which is how nine kept the creator-only filter
 * `where: { id, userId: session.user.id }` and answered a colleague with 404.
 *
 * Part 1 therefore finds the routes itself. It walks every `route.ts` under
 * this folder, and every one that exports a GET must open the job with the
 * read reach (`assertInspectionReadable`, `resolveInspectionReach`, or
 * `resolveInspectionFinancialReach` paired with the money gate). The only other
 * way through is a named entry in EXCEPTIONS below, with a one-line reason; the
 * list is counted, so it can shrink but cannot grow without a visible change
 * to this file. A new route is checked on the day it is added.
 *
 * Part 1 is DB-free (route files are parsed with the TypeScript compiler, never
 * imported), with planted trees proving it fires.
 *
 * Named limit: Part 1 is a tripwire for the route written in good faith, not a
 * proof against source deliberately shaped to read as safe (dead branches,
 * values laundered through helpers in other files). It reads what a handler
 * does with the reach answer (stops on refusal, or runs its job query only on
 * `ok`) and what it filters on (any `userId` or `user` key that names the
 * caller, through any chain of local aliases). What a route returns to each
 * role is proved by behaviour tests, not by this file: the export-data and
 * insurer-profile read-reach tests, the money tests and the report tests. Part 2 is behavioural, for
 * the report GET: the read widens to the technician, but the cost estimate
 * (rates, subtotals, totals) is money and is withheld unless the caller has the
 * FINANCIAL reach (the job's owner, or a MANAGER / ADMIN of the organisation;
 * D-023 / RA-7771).
 */
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { NextRequest } from "next/server";

// ─── Part 1: static guard ──────────────────────────────────────────────────

const ROUTE_ROOT = path.resolve(__dirname, "..");

/**
 * GETs that do not open the job with the read reach, and why. Keyed by the path
 * under `app/api/inspections/[id]/`. One line per entry. The count is pinned:
 * adding an entry means changing EXPECTED_EXCEPTION_COUNT too, in the diff.
 */
const EXCEPTIONS: Record<string, string> = {
  "australian-compliance/route.ts":
    "carries an asbestos removal quote (money) that the money filter does not cover; D-028 leaves it owner-only until decided",
  "generate-invoice/route.ts":
    "money: opens the job with resolveInvoiceableJob, the one owner of a job's invoice (RA-8066), behind assertMoneyViewer",
  "guidewire/route.ts":
    "builds the insurer payload under the caller's own technician name and licence, so it stays on the write reach",
  "make-safe/route.ts":
    "reads through its own authorise(..., \"read\") helper, which calls assertInspectionReadable; the check cannot see through a helper",
  "report-prefill/route.ts":
    "prefills the form for the caller who is about to generate a report, with the law taken from the caller's own organisation; left on the write gate",
  "similar-jobs/route.ts":
    "spends the caller's own AI key and subscription on each call, so it stays on the write reach",
  "voice/fire-walkthrough/route.ts":
    "the walkthrough state belongs to the assigned technician (D-028), read through the assigned-write gate",
};
const EXPECTED_EXCEPTION_COUNT = 7;

/** The functions that decide whether the caller may read a job. */
const READ_REACH_OWNERS = [
  "assertInspectionReadable",
  "resolveInspectionReach",
  "resolveInspectionFinancialReach",
];
/** The financial reach is only the job's reach: money still needs its own gate. */
const MONEY_GATES = ["assertMoneyViewer", "canSeeMoney", "moneySafe"];
const WRITE_GATES = [
  "assertInspectionTenancy",
  "resolveInspectionWrite",
  "assertInspectionAssignedWrite",
];

type GetHandler =
  | { kind: "none" }
  | { kind: "unverifiable"; why: string }
  | { kind: "handler"; node: ts.Node };

function exportedHandler(sf: ts.SourceFile, name: string): ts.Node | null {
  for (const stmt of sf.statements) {
    const exported = ts
      .getModifiers(stmt as ts.HasModifiers)
      ?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (!exported) continue;
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === name) return stmt;
    if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.name.text === name && d.initializer) {
          return d.initializer;
        }
      }
    }
  }
  return null;
}

/** Top-level functions and bindings of one file, by name. */
function localFunctions(sf: ts.SourceFile): Map<string, ts.Node> {
  const fns = new Map<string, ts.Node>();
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) fns.set(stmt.name.text, stmt);
    if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.initializer) fns.set(d.name.text, d.initializer);
      }
    }
  }
  return fns;
}

/**
 * What the file exports as GET. A GET that arrives through `export { GET } from`
 * or `export *` cannot be read here, so it is reported, never silently passed.
 */
function getHandler(sf: ts.SourceFile): GetHandler {
  const direct = exportedHandler(sf, "GET");
  if (direct) return { kind: "handler", node: direct };
  for (const stmt of sf.statements) {
    if (!ts.isExportDeclaration(stmt)) continue;
    if (!stmt.exportClause) {
      if (stmt.moduleSpecifier) {
        return { kind: "unverifiable", why: "re-exports everything from another module" };
      }
      continue;
    }
    if (!ts.isNamedExports(stmt.exportClause)) continue;
    for (const el of stmt.exportClause.elements) {
      if (el.name.text !== "GET") continue;
      if (stmt.moduleSpecifier) {
        return { kind: "unverifiable", why: "GET is re-exported from another module" };
      }
      const local = localFunctions(sf).get((el.propertyName ?? el.name).text);
      return local
        ? { kind: "handler", node: local }
        : { kind: "unverifiable", why: "GET is exported by name and its body was not found" };
    }
  }
  return { kind: "none" };
}

function calledNames(node: ts.Node): Set<string> {
  const names = new Set<string>();
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      if (ts.isIdentifier(callee)) names.add(callee.text);
      if (ts.isPropertyAccessExpression(callee)) names.add(callee.name.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return names;
}

const SESSION_USER_ID = /^session!?\??\.user!?\??\.id$/;
/** A value that names the caller: `session.user.id`, a bound `userId`, or text that holds either. */
const NAMES_CALLER = /session!?\??\.user|\buserId\b/;

/**
 * The caller pinned as the job's creator inside any `where` literal, at any
 * depth. Design (RA-8734, repeated finding): this is not a list of spellings.
 * A `userId` or `user` key whose value names the caller, whatever the shape
 * (`userId: session.user.id`, a local alias, `user: { is: { id: caller } }`),
 * is a creator filter. A key filtering by someone else's id is not.
 */
function creatorFilters(node: ts.Node): string[] {
  const hits: string[] = [];
  // Names bound to the caller's id in this scope, followed to a fixed point
  // (`const caller = session.user.id; const owner = caller;` is two hops).
  const callerNames = new Set<string>(["userId"]);
  const isCallerValue = (v: ts.Node): boolean =>
    SESSION_USER_ID.test(v.getText().replace(/\s/g, "")) || (ts.isIdentifier(v) && callerNames.has(v.text));
  let grew = true;
  while (grew) {
    grew = false;
    const find = (n: ts.Node) => {
      let name: string | undefined;
      let value: ts.Node | undefined;
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
        name = n.name.text;
        value = n.initializer;
      } else if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(n.left)
      ) {
        name = n.left.text;
        value = n.right;
      }
      if (name && value && !callerNames.has(name) && isCallerValue(value)) {
        callerNames.add(name);
        grew = true;
      }
      ts.forEachChild(n, find);
    };
    find(node);
  }
  const namesCaller = (value: ts.Node) =>
    SESSION_USER_ID.test(value.getText().replace(/\s/g, "")) ||
    NAMES_CALLER.test(value.getText()) ||
    (ts.isIdentifier(value) && callerNames.has(value.text));
  const scan = (obj: ts.Node) => {
    const walk = (n: ts.Node) => {
      if (ts.isObjectLiteralExpression(n)) {
        for (const p of n.properties) {
          if (ts.isShorthandPropertyAssignment(p) && (p.name.text === "userId" || p.name.text === "user")) {
            hits.push(p.getText());
          }
          if (ts.isPropertyAssignment(p)) {
            const key = p.name.getText();
            const value = p.initializer;
            if ((key === "userId" || key === "user") && namesCaller(value)) hits.push(p.getText());
          }
        }
      }
      ts.forEachChild(n, walk);
    };
    walk(obj);
  };
  const visit = (n: ts.Node) => {
    if (
      ts.isPropertyAssignment(n) &&
      n.name.getText() === "where" &&
      ts.isObjectLiteralExpression(n.initializer)
    ) {
      scan(n.initializer);
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return hits;
}

/** Every call to a read-reach owner inside `node`. */
function reachCalls(node: ts.Node): ts.CallExpression[] {
  const out: ts.CallExpression[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const c = n.expression;
      const name = ts.isIdentifier(c) ? c.text : ts.isPropertyAccessExpression(c) ? c.name.text : "";
      if ((READ_REACH_OWNERS as readonly string[]).includes(name)) out.push(n);
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return out;
}

/**
 * True when the handler stops on a refused reach: an `if` whose condition
 * contains `!<result>.ok` and whose branch returns or throws. Reading `.ok`
 * and doing nothing with it opens nothing (RA-8734, repeated finding: the
 * check is on what the handler DOES with the answer, not on a mention of it).
 */
function reachRefusalStops(call: ts.CallExpression, handler: ts.Node): boolean {
  let parent: ts.Node = call.parent;
  while (ts.isAwaitExpression(parent) || ts.isParenthesizedExpression(parent)) parent = parent.parent;
  let bound: string | undefined;
  let direct = false;
  if (ts.isPropertyAccessExpression(parent)) {
    if (parent.name.text !== "ok") return false;
    direct = true;
  } else if (ts.isVariableDeclaration(parent)) {
    if (ts.isObjectBindingPattern(parent.name)) {
      const ok = parent.name.elements.find((e) => (e.propertyName ?? e.name).getText() === "ok");
      if (!ok) return false;
      bound = ok.name.getText();
    } else {
      bound = parent.name.getText();
    }
  } else {
    return false;
  }
  const exits = (n: ts.Node): boolean => {
    let found = false;
    const visit = (c: ts.Node) => {
      if (ts.isReturnStatement(c) || ts.isThrowStatement(c)) found = true;
      ts.forEachChild(c, visit);
    };
    visit(n);
    return found;
  };
  const refusal = (c: ts.Node): boolean => {
    const text = c.getText().replace(/\s/g, "");
    if (direct) return false;
    if (ts.isPrefixUnaryExpression(c) && c.operator === ts.SyntaxKind.ExclamationToken) {
      const inner = c.operand.getText().replace(/[!?\s]/g, "");
      return inner === `${bound}.ok` || inner === bound;
    }
    if (ts.isBinaryExpression(c) && c.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
      return refusal(c.left) || refusal(c.right);
    }
    if (ts.isParenthesizedExpression(c)) return refusal(c.expression);
    return false;
  };
  if (direct) {
    // `if (!(await owner(...)).ok) return ...`: the call sits in the condition.
    let up: ts.Node = parent.parent;
    if (!(ts.isPrefixUnaryExpression(up) && up.operator === ts.SyntaxKind.ExclamationToken)) return false;
    while (up.parent && !ts.isIfStatement(up.parent) && !ts.isBlock(up.parent)) up = up.parent;
    return !!up.parent && ts.isIfStatement(up.parent) && up.parent.expression === up && exits(up.parent.thenStatement);
  }
  let stops = false;
  const visit = (n: ts.Node) => {
    if (ts.isIfStatement(n) && refusal(n.expression) && exits(n.thenStatement)) stops = true;
    // The dependent work lives only in the ok branch: `x.ok ? work : null`, `x.ok && work`.
    const isOk = (c: ts.Node) => c.getText().replace(/[!?\s]/g, "") === `${bound}.ok` || (!direct && c.getText() === bound);
    if (ts.isConditionalExpression(n) && isOk(n.condition)) stops = true;
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      const flat = (c: ts.Expression): ts.Expression[] =>
        ts.isBinaryExpression(c) && c.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
          ? [...flat(c.left), ...flat(c.right)]
          : [c];
      const parts = flat(n);
      const at = parts.findIndex((c) => isOk(c) && !c.getText().startsWith("!"));
      if (at >= 0 && at < parts.length - 1) stops = true;
    }
    ts.forEachChild(n, visit);
  };
  visit(handler);
  return stops;
}

/** Problems with one file's GET; empty means it opens the job with the read reach. */
function readReachProblems(source: string, file = "planted.ts"): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const found = getHandler(sf);
  if (found.kind === "none") return ["no exported GET handler"];
  if (found.kind === "unverifiable") return [`GET cannot be checked: ${found.why}`];
  const get = found.node;
  const problems: string[] = [];
  const calls = calledNames(get);
  if (!READ_REACH_OWNERS.some((owner) => calls.has(owner))) {
    problems.push(`GET does not open the job with the read reach (${READ_REACH_OWNERS.join(", ")})`);
  }
  for (const call of reachCalls(get)) {
    if (!reachRefusalStops(call, get)) {
      problems.push(`GET calls ${call.expression.getText()} but does not stop on its refusal (an if (!result.ok) that returns or throws), so a refusal opens nothing`);
    }
  }
  if (calls.has("resolveInspectionFinancialReach") && !MONEY_GATES.some((g) => calls.has(g))) {
    problems.push("GET uses the financial reach without a money gate (assertMoneyViewer, canSeeMoney or moneySafe)");
  }
  for (const gate of WRITE_GATES) {
    if (calls.has(gate)) problems.push(`GET calls the write gate ${gate}`);
  }
  for (const hit of creatorFilters(get)) {
    problems.push(`GET keeps a creator-only filter (${hit})`);
  }
  // A creator-only filter one call away is still the GET's filter: follow the
  // functions this file defines, however deep.
  const local = localFunctions(sf);
  const seen = new Set<string>();
  const queue = [...calls];
  while (queue.length > 0) {
    const name = queue.pop() as string;
    const body = local.get(name);
    if (!body || seen.has(name)) continue;
    seen.add(name);
    for (const hit of creatorFilters(body)) {
      problems.push(`GET reaches a creator-only filter through ${name} (${hit})`);
    }
    queue.push(...calledNames(body));
  }
  return problems;
}

/** Every `route.ts` below `root`, as a path relative to it, tests excluded. */
function walkRoutes(root: string, rel = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (entry.name === "__tests__") continue;
      out.push(...walkRoutes(root, next));
    } else if (/^route\.(ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) {
      out.push(next);
    }
  }
  return out.sort();
}

function hasGet(root: string, rel: string): boolean {
  const sf = ts.createSourceFile(
    rel,
    readFileSync(path.join(root, rel), "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  return getHandler(sf).kind !== "none";
}

/** The GET routes under `root`, found by walking it. */
function discoverGetRoutes(root: string): string[] {
  return walkRoutes(root).filter((rel) => hasGet(root, rel));
}

/** Everything wrong with `root`'s GET routes, given an exception list. */
function auditRoutes(root: string, exceptions: Record<string, string>): string[] {
  const failures: string[] = [];
  const routes = discoverGetRoutes(root);
  for (const rel of routes) {
    const problems = readReachProblems(readFileSync(path.join(root, rel), "utf8"), rel);
    const excepted = rel in exceptions;
    if (problems.length > 0 && !excepted) failures.push(`${rel}: ${problems.join("; ")}`);
    if (problems.length === 0 && excepted) {
      failures.push(`${rel}: is on the exception list but now passes; remove the entry`);
    }
  }
  for (const [rel, reason] of Object.entries(exceptions)) {
    if (!routes.includes(rel)) failures.push(`${rel}: is on the exception list but is not a GET route`);
    if (reason.trim().length < 20 || /[\r\n]/.test(reason)) {
      failures.push(`${rel}: the reason must be one line of at least 20 characters`);
    }
  }
  return failures;
}

/** Writes a throwaway `[id]` tree and runs `run` against its root. */
function withTree(files: Record<string, string>, run: (root: string) => void): void {
  const root = mkdtempSync(path.join(os.tmpdir(), "read-reach-"));
  try {
    for (const [rel, source] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      writeFileSync(path.join(root, rel), source);
    }
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const CLEAN_GET = `
  export async function GET(req, { params }) {
    const t = await assertInspectionReadable(session, id);
    if (!t.ok) return Response.json({}, { status: 404 });
    return Response.json(await prisma.inspection.findUnique({ where: { id } }));
  }`;
const CREATOR_ONLY_GET = `
  export async function GET(req, { params }) {
    const i = await prisma.inspection.findFirst({ where: { id, userId: session.user.id } });
    return Response.json(i);
  }`;

const GET_ROUTES = discoverGetRoutes(ROUTE_ROOT);

describe("static guard: every GET under inspections/[id] opens the job with the read reach", () => {
  it("finds the routes by walking the folder", () => {
    // Positive control: a nested route, a top-level one and the folder's own
    // route.ts are all seen. The floor can only be missed by a walker that broke.
    expect(GET_ROUTES).toContain("report/route.ts");
    expect(GET_ROUTES).toContain("sketches/[sketchId]/evidence-pins/route.ts");
    expect(GET_ROUTES).toContain("route.ts");
    expect(GET_ROUTES.length).toBeGreaterThanOrEqual(50);
  });

  for (const rel of GET_ROUTES.filter((r) => !(r in EXCEPTIONS))) {
    it(rel, () => {
      const source = readFileSync(path.join(ROUTE_ROOT, rel), "utf8");
      expect(readReachProblems(source, rel)).toEqual([]);
    });
  }

  it("the exception list is honest, one line each, and its size is pinned", () => {
    expect(
      auditRoutes(ROUTE_ROOT, EXCEPTIONS).filter((f) => f.includes("exception list") || f.includes("reason")),
    ).toEqual([]);
    expect(Object.keys(EXCEPTIONS).length).toBe(EXPECTED_EXCEPTION_COUNT);
  });

  it("PLANTED: a new route with a creator-only GET fails the folder audit", () => {
    withTree(
      { "report/route.ts": CLEAN_GET, "brand-new-thing/route.ts": CREATOR_ONLY_GET },
      (root) => {
        const failures = auditRoutes(root, {});
        expect(failures).toHaveLength(1);
        expect(failures[0]).toMatch(/^brand-new-thing\/route\.ts: .*creator-only filter/);
      },
    );
  });

  it("PLANTED: a new route in a deep folder is found too", () => {
    withTree({ "a/b/[c]/route.ts": CREATOR_ONLY_GET }, (root) => {
      expect(auditRoutes(root, {}).join("\n")).toMatch(/a\/b\/\[c\]\/route\.ts/);
    });
  });

  it("PLANTED: only the exception list lets a failing GET through", () => {
    withTree({ "x/route.ts": CREATOR_ONLY_GET }, (root) => {
      expect(auditRoutes(root, { "x/route.ts": "kept on purpose for this planted test" })).toEqual([]);
    });
  });

  it("PLANTED: an exception that now passes, or names no GET route, is reported", () => {
    withTree({ "x/route.ts": CLEAN_GET }, (root) => {
      const failures = auditRoutes(root, {
        "x/route.ts": "kept on purpose for this planted test",
        "gone/route.ts": "kept on purpose for this planted test",
      });
      expect(failures.join("\n")).toMatch(/x\/route\.ts: is on the exception list but now passes/);
      expect(failures.join("\n")).toMatch(/gone\/route\.ts: is on the exception list but is not a GET route/);
    });
  });

  it("PLANTED: a reason that is empty or spans lines is reported", () => {
    withTree({ "x/route.ts": CREATOR_ONLY_GET }, (root) => {
      expect(auditRoutes(root, { "x/route.ts": "todo" }).join("\n")).toMatch(/one line/);
      expect(auditRoutes(root, { "x/route.ts": "first line of the reason\nsecond line" }).join("\n")).toMatch(
        /one line/,
      );
    });
  });

  it("PLANTED: a GET that arrives by re-export is reported, not passed", () => {
    withTree({ "x/route.ts": `export { GET } from "../shared";` }, (root) => {
      expect(auditRoutes(root, {}).join("\n")).toMatch(/GET cannot be checked/);
    });
  });

  it("PLANTED: a creator-only filter one helper away is caught", () => {
    const p = readReachProblems(`
      async function loadOwned(id, userId) {
        return prisma.inspection.findFirst({ where: { id, userId } });
      }
      export async function GET(req) {
        const t = await assertInspectionReadable(session, id);
        if (!t.ok) return null;
        return Response.json(await loadOwned(id, session.user.id));
      }`);
    expect(p.join("\n")).toMatch(/through loadOwned/);
  });

  it("PLANTED: a creator-only filter in the GET itself is caught", () => {
    const p = readReachProblems(`
      export async function GET(req, { params }) {
        const session = await getServerSession(authOptions);
        const t = await assertInspectionReadable(session, id);
        if (!t.ok) return null;
        const i = await prisma.inspection.findFirst({ where: { id, userId: session.user.id } });
      }`);
    expect(p.join("\n")).toMatch(/creator-only filter/);
  });

  it("PLANTED: a creator filter through a bound userId is caught", () => {
    const p = readReachProblems(`
      export async function GET(req) {
        const userId = session.user.id;
        const t = await assertInspectionReadable(session, id);
        if (!t.ok) return null;
        await prisma.x.findMany({ where: { inspection: { userId } } });
      }`);
    expect(p.join("\n")).toMatch(/creator-only filter/);
  });

  it("PLANTED: a creator filter written as a user relation is caught", () => {
    for (const where of [
      "{ id, user: { is: { id: session.user.id } } }",
      "{ id, user: { id: session.user.id } }",
      "{ id, user: { id: { equals: session.user.id } } }",
    ]) {
      const p = readReachProblems(`
        export async function GET(req) {
          const t = await assertInspectionReadable(session, id);
          if (!t.ok) return null;
          await prisma.inspection.findFirst({ where: ${where} });
        }`);
      expect(p.join("\n"), where).toMatch(/creator-only filter/);
    }
  });

  it("PLANTED: a creator filter through a local alias of the caller's id is caught", () => {
    const p = readReachProblems(`
      export async function GET(req) {
        const uid = session.user.id;
        const t = await assertInspectionReadable(session, id);
        if (!t.ok) return null;
        await prisma.inspection.findFirst({ where: { id, userId: uid } });
      }`);
    expect(p.join("\n")).toMatch(/creator-only filter/);
  });

  it("PLANTED: a filter by someone else's id is not a creator filter", () => {
    const p = readReachProblems(`
      export async function GET(req) {
        const t = await assertInspectionReadable(session, id);
        if (!t.ok) return null;
        await prisma.setting.findFirst({ where: { userId: ownerId } });
      }`);
    expect(p).toEqual([]);
  });

  it("PLANTED: a reach result that is never checked is caught, however it is bound", () => {
    for (const body of [
      "await assertInspectionReadable(session, id);",
      "const t = await assertInspectionReadable(session, id);",
      "const t = await assertInspectionReadable(session, id); void t.data;",
      "const { data } = await assertInspectionReadable(session, id);",
    ]) {
      const p = readReachProblems(`
        export async function GET(req) {
          ${body}
          return Response.json(await prisma.inspection.findUnique({ where: { id } }));
        }`);
      expect(p.join("\n"), body).toMatch(/does not stop on its refusal/);
    }
  });

  it("PLANTED: a reach result that is read but does not stop the handler is caught", () => {
    for (const body of [
      "const t = await assertInspectionReadable(session, id); void t.ok; if (false) return null;",
      "const t = await assertInspectionReadable(session, id); if (!t.ok) { console.log('no'); }",
      "const t = await assertInspectionReadable(session, id); if (t.ok === 1) return null;",
    ]) {
      const p = readReachProblems(`
        export async function GET(req) {
          ${body}
          return Response.json(await prisma.inspection.findUnique({ where: { id } }));
        }`);
      expect(p.join("\n"), body).toMatch(/does not stop on its refusal/);
    }
  });

  it("PLANTED: a creator filter through two hops of local aliases is caught", () => {
    const p = readReachProblems(`
      export async function GET(req) {
        const caller = session.user.id;
        const ownerAlias = caller;
        const t = await assertInspectionReadable(session, id);
        if (!t.ok) return null;
        await prisma.inspection.findFirst({ where: { id, userId: ownerAlias } });
      }`);
    expect(p.join("\n")).toMatch(/creator-only filter/);
  });

  it("PLANTED: a query that runs only in the ok branch counts as stopping on refusal", () => {
    for (const body of [
      "const t = await assertInspectionReadable(session, id); const i = t.ok ? await prisma.inspection.findUnique({ where: { id } }) : null;",
      "const t = await assertInspectionReadable(session, id); const i = (await canSee(session)) && t.ok && (await prisma.inspection.findUnique({ where: { id } }));",
    ]) {
      expect(readReachProblems(`export async function GET(req) { ${body} }`), body).toEqual([]);
    }
  });

  it("PLANTED: a reach result checked directly, by binding or by destructuring passes", () => {
    for (const body of [
      "if (!(await assertInspectionReadable(session, id)).ok) return null;",
      "const t = await assertInspectionReadable(session, id); if (!t.ok) return null;",
      "const { ok } = await assertInspectionReadable(session, id); if (!ok) return null;",
    ]) {
      expect(
        readReachProblems(`
          export async function GET(req) {
            ${body}
            return Response.json(await prisma.inspection.findUnique({ where: { id } }));
          }`),
        body,
      ).toEqual([]);
    }
  });

  it("PLANTED: a route written as route.js, route.tsx or route.mjs is still walked", () => {
    for (const name of ["route.js", "route.tsx", "route.mjs"]) {
      withTree({ [`x/${name}`]: CREATOR_ONLY_GET }, (root) => {
        expect(discoverGetRoutes(root)).toEqual([`x/${name}`]);
        expect(auditRoutes(root, {}).join("\n")).toMatch(new RegExp(`x/${name.replace(".", "\\.")}: `));
      });
    }
  });

  it("PLANTED: the write gate on a GET is caught", () => {
    const p = readReachProblems(`
      export async function GET(req) {
        const tenancy = await assertInspectionTenancy(session, id);
      }`);
    expect(p.join("\n")).toMatch(/does not open the job with the read reach/);
    expect(p).toContain("GET calls the write gate assertInspectionTenancy");
  });

  it("PLANTED: the financial reach without a money gate is caught, and with one passes", () => {
    const bare = readReachProblems(`
      export async function GET(req) {
        const reach = await resolveInspectionFinancialReach(session);
        if (!reach.ok) return null;
      }`);
    expect(bare.join("\n")).toMatch(/without a money gate/);
    expect(
      readReachProblems(`
        export async function GET(req) {
          await assertMoneyViewer(session);
          const reach = await resolveInspectionFinancialReach(session);
          if (!reach.ok) return null;
        }`),
    ).toEqual([]);
  });

  it("PLANTED: a clean GET passes, and a POST's creator filter is not the GET's problem", () => {
    const p = readReachProblems(`
      export async function GET(req) {
        const tenancy = await assertInspectionReadable(session, id);
        if (!tenancy.ok) return null;
        await prisma.inspection.findUnique({ where: { id } });
      }
      export async function POST(req) {
        await prisma.inspection.update({ where: { id, userId: session.user.id } });
      }`);
    expect(p).toEqual([]);
  });

  it("PLANTED: a file with no GET is reported by the checker and skipped by the walker", () => {
    expect(readReachProblems(`export async function POST() {}`)).toEqual(["no exported GET handler"]);
    withTree({ "x/route.ts": `export async function POST() {}` }, (root) => {
      expect(discoverGetRoutes(root)).toEqual([]);
    });
  });
});

// ─── Part 2: report GET, behavioural ───────────────────────────────────────

const { getServerSession, userFindUnique, inspectionFindFirst } = vi.hoisted(() => ({
  getServerSession: vi.fn(),
  userFindUnique: vi.fn(),
  inspectionFindFirst: vi.fn(),
}));

vi.mock("next-auth", () => ({ getServerSession }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/organization-credits", () => ({
  getMembershipStart: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/nir-report-generation", () => ({ generateNIRPDF: vi.fn() }));
vi.mock("@/lib/reports/claim-sketch-floors", () => ({ claimSketchesToFloors: vi.fn() }));
vi.mock("@/lib/reports/append-sketch-pages", () => ({ appendSketchPages: vi.fn() }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: userFindUnique, findMany: vi.fn().mockResolvedValue([]) },
    inspection: { findFirst: inspectionFindFirst },
  },
}));

import { GET as getReport } from "../report/route";

const OWNER = "owner-1";
const ORG = "org_1";

const USERS: Record<string, { role: "USER" | "MANAGER" | "ADMIN"; organizationId: string }> = {
  [OWNER]: { role: "ADMIN", organizationId: ORG },
  "tech-1": { role: "USER", organizationId: ORG },
  "manager-1": { role: "MANAGER", organizationId: ORG },
};

const COST_LINE = {
  id: "ce_1",
  category: "Drying",
  description: "Dehumidifier hire",
  quantity: 3,
  unit: "day",
  rate: 95,
  subtotal: 285,
  contingency: 0,
  total: 285,
};

function inspectionFixture() {
  return {
    id: "insp_1",
    userId: OWNER,
    workspaceId: null,
    inspectionNumber: "INS-1",
    status: "ESTIMATED",
    propertyAddress: "1 Test St",
    propertyPostcode: "4000",
    inspectionDate: new Date("2026-10-01"),
    completedAt: null,
    updatedAt: new Date("2026-10-02"),
    technicianName: "Tech",
    environmentalData: null,
    moistureReadings: [],
    affectedAreas: [],
    scopeItems: [],
    classifications: [],
    costEstimates: [COST_LINE],
    photos: [],
    claimSketches: [],
    report: null,
  };
}

/**
 * Emulates the database for `inspection.findFirst`: the job belongs to OWNER
 * in ORG. A `where` that pins a `userId` or an organisation matches only when
 * it names the owner or the owner's organisation; a bare id always matches.
 */
function emulateInspectionFindFirst() {
  inspectionFindFirst.mockImplementation(
    async (args: { where: unknown; select?: Record<string, unknown>; include?: unknown }) => {
      const where = JSON.stringify(args.where);
      const pinned = where.includes('"userId"') || where.includes("organizationId");
      const matches =
        !pinned ||
        where.includes(`"userId":"${OWNER}"`) ||
        where.includes(`"organizationId":"${ORG}"`);
      if (!matches) return null;
      const row = inspectionFixture();
      if (args.include) return row;
      return { id: row.id, userId: row.userId, workspaceId: row.workspaceId };
    },
  );
}

function signIn(id: string) {
  getServerSession.mockResolvedValue({ user: { id, role: USERS[id].role } });
  userFindUnique.mockImplementation(async (args: { where: { id: string } }) => {
    const u = USERS[args.where.id];
    return u
      ? {
          ...u,
          email: `${args.where.id}@example.com`,
          organizationLeftAt: null,
          organizationLeftId: null,
        }
      : null;
  });
}

const reportReq = () =>
  new NextRequest("http://localhost/api/inspections/insp_1/report?format=json");
const ctx = { params: Promise.resolve({ id: "insp_1" }) };

describe("C3 behavioural: report GET for the assigned technician", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    emulateInspectionFindFirst();
  });

  it("the assigned technician (USER, same organisation) gets the report", async () => {
    signIn("tech-1");

    const res = await getReport(reportReq(), ctx);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.inspection.id).toBe("insp_1");
  });

  it("the technician's report withholds the cost estimate: no rates, no totals", async () => {
    signIn("tech-1");

    const res = await getReport(reportReq(), ctx);
    const body = await res.json();

    expect(body.costEstimate).toBeNull();
    const text = JSON.stringify(body);
    expect(text).not.toContain("Dehumidifier hire");
    expect(text).not.toContain('"rate"');
    // Match the money fields only: the body also carries ISO timestamps, whose
    // milliseconds can read ".285".
    expect(text).not.toMatch(/"(subtotal|total)":285\b/);
  });

  it("the owner gets the cost estimate with its rates", async () => {
    signIn(OWNER);

    const res = await getReport(reportReq(), ctx);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.costEstimate.items[0].rate).toBe(95);
    expect(body.costEstimate.total).toBe(285);
  });

  it("a MANAGER of the organisation gets the cost estimate", async () => {
    signIn("manager-1");

    const res = await getReport(reportReq(), ctx);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.costEstimate.items[0].rate).toBe(95);
  });
});
