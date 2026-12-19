/**
 * The platform-support checks are asynchronous, so each returns a Promise, and
 * a Promise is always truthy. `role === "ADMIN" && isPlatformSupportOperator(id)`
 * without `await` would make every business owner a platform operator, on the
 * shared deployment too. TypeScript does not catch every such shape (`!check()`
 * compiles), so this reads every source file and allows one shape only: a
 * direct `await check(...)`.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const CHECKS = new Set([
  "isPlatformSupportOperator",
  "isAllowlistedPlatformSupportOperator",
  "verifyPlatformSupportOperator",
  "requirePlatformSupportPage",
]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      return ["__tests__", "node_modules"].includes(entry.name) ? [] : sourceFiles(full);
    }
    return /\.tsx?$/.test(entry.name) && !/\.(test|spec)\./.test(entry.name) ? [full] : [];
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

const files = ["app", "lib", "components"]
  .flatMap((dir) => sourceFiles(join(ROOT, dir)))
  .concat(join(ROOT, "proxy.ts"), join(ROOT, "instrumentation.ts"))
  .map((path) => ({ path: relative(ROOT, path), text: readFileSync(path, "utf8") }));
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

  it("finds every caller, and each one awaits", () => {
    expect(using.length).toBeGreaterThan(45);
    expect(using.flatMap(({ path, text }) => unsafeUses(path, text))).toEqual([]);
  });
});
