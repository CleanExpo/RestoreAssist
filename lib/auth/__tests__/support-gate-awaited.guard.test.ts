/**
 * The platform-support checks are asynchronous, so each returns a Promise, and
 * a Promise is always truthy. `role === "ADMIN" && isPlatformSupportOperator(id)`
 * without `await` would make every business owner a platform operator, on the
 * shared deployment too. TypeScript does not catch every such shape (`!check()`
 * compiles), so this reads every source file in the repository and allows one
 * shape only: a direct `await check(...)`. Every asynchronous yes/no rule in the
 * permission files is covered as soon as it is written.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
/** Where permission rules live. Each async function here answering yes or no is a check. */
const RULE_FILES = ["lib/admin-auth.ts", "lib/auth/assert-tenancy.ts", "lib/billing/addon-preview.ts"];

function yesNoRules(name: string, text: string): string[] {
  return ts
    .createSourceFile(name, text, ts.ScriptTarget.Latest, true)
    .statements.filter(ts.isFunctionDeclaration)
    .filter((fn) => fn.type?.getText().replace(/\s/g, "") === "Promise<boolean>")
    .flatMap((fn) => (fn.name ? [fn.name.text] : []));
}

const CHECKS = new Set([
  // These two answer with a response or a redirect, not yes or no.
  "verifyPlatformSupportOperator",
  "requirePlatformSupportPage",
  ...RULE_FILES.flatMap((path) => yesNoRules(path, readFileSync(join(ROOT, path), "utf8"))),
]);

/** Installed, generated and test folders. Dot folders are skipped too. */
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

/** Every use of a check that is not `await check(...)`, an import or its definition. */
function unsafeUses(name: string, text: string): string[] {
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && CHECKS.has(node.text)) {
      const parent = node.parent;
      const declared =
        ts.isImportSpecifier(parent) ||
        (ts.isFunctionDeclaration(parent) && parent.name === node);
      const awaited =
        ts.isCallExpression(parent) &&
        parent.expression === node &&
        ts.isAwaitExpression(parent.parent);
      if (!declared && !awaited) {
        const { line } = file.getLineAndCharacterOfPosition(node.getStart());
        found.push(`${name}:${line + 1} ${node.text}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

const files = sourceFiles(ROOT).map((path) => ({
  path: relative(ROOT, path),
  text: readFileSync(path, "utf8"),
}));
const using = files.filter(({ text }) => [...CHECKS].some((name) => text.includes(name)));

describe("platform-support checks are always awaited", () => {
  it.each([
    ["in a condition", "if (isPlatformSupportOperator(id)) grant();"],
    ["negated", "if (!isPlatformSupportOperator(id)) refuse();"],
    ["after &&", 'const ok = role === "ADMIN" && isAllowlistedPlatformSupportOperator(id);'],
    ["read straight off the promise", "if (verifyPlatformSupportOperator(auth).response) return;"],
    ["passed along", "rows.filter(isPlatformSupportOperator);"],
    ["renamed", "const check = isPlatformSupportOperator;"],
    ["returned", "const f = () => isPlatformSupportOperator(id);"],
  ])("catches a check used %s", (_name, code) => {
    expect(unsafeUses("planted.ts", code)).toHaveLength(1);
  });

  it("allows an awaited check", () => {
    expect(
      unsafeUses("ok.ts", "if (!(await isPlatformSupportOperator(id))) refuse();"),
    ).toEqual([]);
  });

  it("covers every yes/no rule, private ones included, across the whole repository", () => {
    expect([...CHECKS]).toEqual(
      expect.arrayContaining([
        "isPlatformSupportOperator",
        "isAllowlistedPlatformSupportOperator",
        "canLinkColleagueReport",
      ]),
    );
    expect(yesNoRules("planted.ts", "async function mayOpen(): Promise<boolean> {}")).toEqual([
      "mayOpen",
    ]);
    const roots = new Set(files.map(({ path }) => path.split("/")[0]));
    expect([...roots]).toEqual(
      expect.arrayContaining([
        "app", "components", "e2e", "hooks", "lib", "mobile", "packages", "scripts", "tools",
        "proxy.ts", "instrumentation.ts",
      ]),
    );
  });

  it("finds every caller, and each one awaits", () => {
    expect(using.length).toBeGreaterThan(45);
    expect(using.flatMap(({ path, text }) => unsafeUses(path, text))).toEqual([]);
  });
});
