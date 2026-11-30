/**
 * RA-8705 — every message we can send is sent by something.
 *
 * In April a change to the dashboard deleted the only calls to the payment
 * failed and subscription ended emails. The senders stayed, typed and tested,
 * with nobody calling them, so nothing failed and customers were told nothing.
 *
 * This asks the TypeScript compiler what each call resolves to, so only a call
 * to the guarded export itself counts: not a comment, an import, a type, or an
 * unrelated function or method that has the same name. It fails when a guarded
 * export has no live call outside its own file and outside tests. Live means
 * the call is not in a function its own file never reaches, and not in code the
 * compiler reports as unreachable. The notice owner is guarded too: deleting
 * the webhook's call to it would otherwise leave the sender "called" by a
 * function nobody runs.
 *
 * Named limit: an EXPORTED function that nothing imports counts as live. Being
 * run by the framework (a route, a page, a cron) and being dead look the same
 * from inside one file.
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

/**
 * A compiler program over a few in-memory files. Only those files and the
 * standard library exist for it, so it stays small; "@/lib/email" resolves to
 * the guarded file and every other import to nothing.
 */
function programFor(sources: Source[]): ts.Program {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    lib: ["lib.es2022.d.ts"],
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.Preserve,
    paths: { "@/*": ["/*"] },
    allowUnreachableCode: false,
    noEmit: true,
    types: [],
  };
  const files = new Map(sources.map((s) => [`/${s.path}`, s.text]));
  const libDir = ts.getDefaultLibFilePath(options).replace(/[^/\\]*$/, "");
  const readLib = (name: string) =>
    name.startsWith(libDir) ? ts.sys.readFile(name) : undefined;
  const host: ts.CompilerHost = {
    getSourceFile: (name, target) => {
      const text = files.get(name) ?? readLib(name);
      return text === undefined
        ? undefined
        : ts.createSourceFile(name, text, target, true);
    },
    fileExists: (name) => files.has(name) || readLib(name) !== undefined,
    readFile: (name) => files.get(name) ?? readLib(name),
    getDefaultLibFileName: () => `${libDir}lib.es2022.d.ts`,
    getDefaultLibLocation: () => libDir,
    getCurrentDirectory: () => "/",
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    writeFile: () => {},
  };
  return ts.createProgram([...files.keys()], options, host);
}

const UNREACHABLE_CODE = 7027;

/** The declarations that live code in this file calls. */
function liveCallTargets(program: ts.Program, file: ts.SourceFile): Set<ts.Node> {
  const checker = program.getTypeChecker();
  const targets = new Set<ts.Node>();
  const reached = new Set<ts.Node>();
  const unreachable = program
    .getSemanticDiagnostics(file)
    .filter((d) => d.code === UNREACHABLE_CODE)
    .map((d) => [d.start!, d.start! + d.length!] as const);

  const declarationsOf = (node: ts.Node): ts.Node[] => {
    let symbol =
      ts.isIdentifier(node) && ts.isShorthandPropertyAssignment(node.parent)
        ? checker.getShorthandAssignmentValueSymbol(node.parent)
        : ts.isIdentifier(node) && ts.isExportSpecifier(node.parent)
          ? checker.getExportSpecifierLocalTargetSymbol(node.parent)
          : checker.getSymbolAtLocation(node);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) {
      symbol = checker.getAliasedSymbol(symbol);
    }
    const found: ts.Node[] = [...(symbol?.declarations ?? [])];
    // `const { sendA: a } = await import(...)` declares a new name for a
    // property of the module: follow it to the property's own declaration.
    for (const d of [...found]) {
      if (ts.isBindingElement(d) && ts.isObjectBindingPattern(d.parent)) {
        const key = d.propertyName ?? d.name;
        if (!ts.isIdentifier(key)) continue;
        const property = checker.getTypeAtLocation(d.parent).getProperty(key.text);
        found.push(...(property?.declarations ?? []));
        if (property && property.flags & ts.SymbolFlags.Alias) {
          found.push(...(checker.getAliasedSymbol(property).declarations ?? []));
        }
      }
    }
    return found;
  };

  /** A named function that runs only if something names it. */
  const waits = (node: ts.Node) =>
    (ts.isFunctionDeclaration(node) &&
      !(ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Export)) ||
    (ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      !!node.initializer &&
      (ts.isArrowFunction(node.initializer) ||
        ts.isFunctionExpression(node.initializer)) &&
      !(ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Export));

  const reach = (node: ts.Node) => {
    if (reached.has(node)) return;
    reached.add(node);
    ts.forEachChild(node, visit);
  };
  const visit = (node: ts.Node): void => {
    const start = node.getStart(file);
    if (unreachable.some(([from, to]) => start >= from && start < to)) return;
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
      if (ts.isIdentifier(name)) {
        for (const d of declarationsOf(name)) targets.add(d);
      }
    }
    if (waits(node)) return;
    // A name in live code brings the waiting function it stands for to life.
    if (ts.isIdentifier(node)) {
      for (const d of declarationsOf(node)) {
        if (d.getSourceFile() === file && waits(d)) reach(d);
      }
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(file, visit);
  return targets;
}

const isTest = (path: string) =>
  /(^|\/)__tests__\/|\.(test|spec)\.[cm]?[jt]sx?$/.test(path);

function uncalled(own: Source, name: RegExp, sources: Source[]): string[] {
  const wanted = exportedNames(own, name);
  const candidates = sources.filter(
    (s) =>
      s.path !== own.path &&
      !isTest(s.path) &&
      wanted.some((n) => s.text.includes(n)),
  );
  const program = programFor([own, ...candidates]);
  const checker = program.getTypeChecker();
  const ownFile = program.getSourceFile(`/${own.path}`)!;
  const declared = new Map<ts.Node, string>();
  const moduleSymbol = checker.getSymbolAtLocation(ownFile);
  for (const exported of moduleSymbol ? checker.getExportsOfModule(moduleSymbol) : []) {
    if (!wanted.includes(exported.name)) continue;
    const target =
      exported.flags & ts.SymbolFlags.Alias
        ? checker.getAliasedSymbol(exported)
        : exported;
    for (const d of target.declarations ?? []) declared.set(d, exported.name);
  }
  const called = new Set<string>();
  for (const { path } of candidates) {
    for (const d of liveCallTargets(program, program.getSourceFile(`/${path}`)!)) {
      const exported = declared.get(d);
      if (exported) called.add(exported);
    }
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
  const ALL = ["sendA", "sendB", "sendC"];
  const IMPORT = 'import { sendA, sendB, sendC } from "@/lib/email";\n';
  const CALLS = "sendA(); sendB(); sendC();";
  const run = (text: string, path = "app/x.ts") =>
    uncalled(own, /^send/, [own, { path, text }]);

  it.each([
    ["an import", IMPORT],
    ["a comment", `${IMPORT}// ${CALLS}`],
    ["a string", `${IMPORT}const s = "${CALLS}";`],
    ["a type", `${IMPORT}type T = typeof sendA; let x: ReturnType<typeof sendB>; const y = sendC;`],
    ["a re-export", 'export { sendA, sendB, sendC } from "@/lib/email";'],
    ["a method of the same name", "const other = { sendA() {}, sendB() {}, sendC() {} };\nother.sendA(); other.sendB(); other.sendC();"],
    ["a local function of the same name", `function sendA() {} function sendB() {} function sendC() {}\n${CALLS}`],
    ["the same name from another module", `import { sendA, sendB, sendC } from "@/lib/other";\n${CALLS}`],
    ["a local name that hides the import", `${IMPORT}export function f(sendA: () => void, sendB: () => void, sendC: () => void) { ${CALLS} }`],
    ["a name with no import", CALLS],
    ["a function nobody calls", `${IMPORT}function neverCalled() { ${CALLS} }`],
    ["an arrow function nobody calls", `${IMPORT}const neverCalled = () => { ${CALLS} };`],
    ["two dead functions calling each other", `${IMPORT}function a() { b(); ${CALLS} } function b() { a(); }`],
    ["code after a return", `${IMPORT}export function f() { return; ${CALLS} }`],
    ["a branch that is always false", `${IMPORT}export function f() { if (false) { ${CALLS} } }`],
  ])("does not count %s", (_name, text) => {
    expect(run(text)).toEqual(ALL);
  });

  it.each(["app/__tests__/x.ts", "app/x.test.ts"])("does not count a test: %s", (path) => {
    expect(run(IMPORT + CALLS, path)).toEqual(ALL);
  });

  it("does not count the own file", () => {
    expect(run("")).toEqual(ALL);
  });

  it.each([
    ["plain", IMPORT + CALLS],
    ["aliased", 'import { sendA as a, sendB as b, sendC as c } from "@/lib/email"; a(); b(); c();'],
    ["namespaced", 'import * as email from "@/lib/email"; email.sendA(); email.sendB(); email.sendC();'],
    ["relative", `import { sendA, sendB, sendC } from "../lib/email";\n${CALLS}`],
    ["destructured from a dynamic import", `export async function f() { const { sendA: a, sendB, sendC } = await import("@/lib/email"); a(); sendB(); sendC(); }`],
    ["on a dynamic import", `export async function f() { const m = await import("@/lib/email"); m.sendA(); (await import("@/lib/email")).sendB(); m.sendC(); }`],
    ["in a then", 'import("@/lib/email").then((m) => { m.sendA(); m.sendB(); m.sendC(); });'],
    ["in a callback", `${IMPORT}export function f(run: (g: () => void) => void) { run(() => { ${CALLS} }); }`],
    ["in a helper that live code calls", `${IMPORT}function helper() { ${CALLS} }\nexport function f() { helper(); }`],
    ["in a helper passed by name", `${IMPORT}const helper = () => { ${CALLS} };\nexport function f(run: (g: () => void) => void) { run(helper); }`],
    ["in a helper exported by name", `${IMPORT}function helper() { ${CALLS} }\nexport { helper };`],
    ["in a default export", `${IMPORT}export default async function f() { ${CALLS} }`],
  ])("counts a call: %s", (_name, text) => {
    expect(run(text)).toEqual([]);
  });

  it("counts one sender at a time", () => {
    expect(run(`${IMPORT}sendB();`)).toEqual(["sendA", "sendC"]);
  });
});
