/**
 * RA-8705 — every message we can send is sent by something.
 *
 * In April a change to the dashboard deleted the only calls to the payment
 * failed and subscription ended emails. The senders stayed, typed and tested,
 * with nobody calling them, so nothing failed and customers were told nothing.
 *
 * This reads the source as code (so a comment, an import or a type is not a
 * call) and fails when a guarded export has no call outside its own file and
 * outside tests. The notice owner is guarded too: deleting the webhook's call
 * to it would otherwise leave the sender "called" by a function nobody runs.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..", "..");

const GUARDED = [
  { file: "lib/email.ts", name: /^send/ },
  { file: "lib/billing/subscription-notice.ts", name: /^tell/ },
];

/** Exported name -> why it may have no caller. Empty: every one is called. */
const ALLOWED_WITHOUT_CALLER: Record<string, string> = {};

type Source = { path: string; text: string };

const parse = ({ path, text }: Source) =>
  ts.createSourceFile(
    path,
    text,
    ts.ScriptTarget.Latest,
    true,
    path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

function exportedNames(source: Source, name: RegExp): string[] {
  const found: string[] = [];
  const isExported = (node: ts.Node) =>
    ts.canHaveModifiers(node) &&
    ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
  for (const node of parse(source).statements) {
    if (ts.isFunctionDeclaration(node) && isExported(node) && node.name) {
      found.push(node.name.text);
    } else if (ts.isVariableStatement(node) && isExported(node)) {
      for (const d of node.declarationList.declarations) {
        if (ts.isIdentifier(d.name)) found.push(d.name.text);
      }
    } else if (
      ts.isExportDeclaration(node) &&
      node.exportClause &&
      ts.isNamedExports(node.exportClause)
    ) {
      for (const e of node.exportClause.elements) found.push(e.name.text);
    }
  }
  return found.filter((n) => name.test(n));
}

/** Names this file calls, resolved through import and destructuring aliases. */
function calledNames(source: Source): Set<string> {
  const alias = new Map<string, string>();
  const called = new Set<string>();
  const visit = (node: ts.Node) => {
    if (
      (ts.isImportSpecifier(node) || ts.isBindingElement(node)) &&
      node.propertyName &&
      ts.isIdentifier(node.propertyName) &&
      ts.isIdentifier(node.name)
    ) {
      alias.set(node.name.text, node.propertyName.text);
    }
    if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression)) called.add(node.expression.text);
      else if (ts.isPropertyAccessExpression(node.expression)) {
        called.add(node.expression.name.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(source));
  for (const [local, original] of alias) if (called.has(local)) called.add(original);
  return called;
}

const isTest = (path: string) =>
  /(^|\/)__tests__\/|\.(test|spec)\.[cm]?[jt]sx?$/.test(path);

function uncalled(own: Source, name: RegExp, sources: Source[]): string[] {
  const wanted = exportedNames(own, name);
  const called = new Set<string>();
  for (const source of sources) {
    if (source.path === own.path || isTest(source.path)) continue;
    if (!wanted.some((n) => source.text.includes(n))) continue;
    for (const n of calledNames(source)) called.add(n);
  }
  return wanted.filter((n) => !called.has(n));
}

function readTree(): Source[] {
  const out: Source[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry.name)) {
        out.push({
          path: relative(ROOT, full).replace(/\\/g, "/"),
          text: readFileSync(full, "utf8"),
        });
      }
    }
  };
  for (const dir of ["app", "lib", "components", "scripts"]) walk(join(ROOT, dir));
  return out;
}

describe("every sender has a caller (RA-8705)", () => {
  const tree = readTree();

  it.each(GUARDED)("$file", ({ file, name }) => {
    const own = tree.find((s) => s.path === file);
    expect(own, `${file} was not found, so nothing was checked`).toBeDefined();
    expect(exportedNames(own!, name).length).toBeGreaterThan(0);
    expect(
      uncalled(own!, name, tree).filter((n) => !(n in ALLOWED_WITHOUT_CALLER)),
      "nothing sends these messages: restore the call, or delete the sender",
    ).toEqual([]);
  });

  it("the allow-list holds no stale entry", () => {
    const dead = GUARDED.flatMap(({ file, name }) =>
      uncalled(tree.find((s) => s.path === file)!, name, tree),
    );
    expect(Object.keys(ALLOWED_WITHOUT_CALLER).filter((n) => !dead.includes(n))).toEqual([]);
  });
});

describe("the guard itself", () => {
  const own: Source = {
    path: "lib/email.ts",
    text: "export async function sendA() {}\nexport const sendB = () => 1;\nfunction sendC() {}\nexport { sendC };\nsendA();",
  };
  const run = (text: string, path = "app/x.ts") =>
    uncalled(own, /^send/, [own, { path, text }]);

  it("does not count an import, a comment, a string, a type, a reference, a test or the own file", () => {
    for (const text of [
      'import { sendA, sendB, sendC } from "@/lib/email";',
      "// sendA(); sendB(); sendC();",
      'const s = "sendA() sendB() sendC()";',
      "type T = typeof sendA; let x: ReturnType<typeof sendB>; const y = sendC;",
    ]) {
      expect(run(text)).toEqual(["sendA", "sendB", "sendC"]);
    }
    const calls = "sendA(); sendB(); sendC();";
    expect(run(calls, "app/__tests__/x.ts")).toEqual(["sendA", "sendB", "sendC"]);
    expect(run(calls, "app/x.test.ts")).toEqual(["sendA", "sendB", "sendC"]);
  });

  it("counts a plain, a namespaced, an aliased and a destructured call", () => {
    expect(run("sendA(); email.sendB(); sendC();")).toEqual([]);
    expect(
      run('import { sendA as a } from "@/lib/email"; a(); const { sendB: b } = await import("@/lib/email"); b();'),
    ).toEqual(["sendC"]);
  });
});
