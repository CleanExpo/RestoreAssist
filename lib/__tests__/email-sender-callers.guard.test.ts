/**
 * RA-8705 — every message we can send is sent by something.
 *
 * In April a change to the dashboard deleted the only calls to the payment
 * failed and subscription ended emails. The senders stayed, typed and tested,
 * with nobody calling them, so nothing failed and customers were told nothing.
 *
 * CALL_SITES is the register: every place that calls a sender, as file and
 * enclosing functions. The TypeScript compiler makes the real list (so a
 * comment, an import, a type or another function of the same name is not a
 * call), and the two must be equal. A call that is deleted, moved or added
 * fails until the register is changed in the same commit, where a reviewer
 * sees it. The notice owner is in it too: deleting the webhook's call to it
 * would otherwise leave the sender "called" by a function nobody runs.
 *
 * Named limit: this proves where the calls are, not that a line runs. It does
 * not judge whether code is alive, beyond dropping what the compiler itself
 * reports as unreachable. That a listed call runs is proven by its caller's
 * own tests (for the notices: subscription-notices.test.ts).
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..", "..");

const GUARDED = [
  { file: "lib/email.ts", name: /^send/ },
  { file: "lib/billing/subscription-notice.ts", name: /^(tell|queue|resend)/ },
  { file: "lib/billing/subscription-receipt.ts", name: /^(send|queue|resend)/ },
];

/**
 * Sender -> the places that call it, sorted, one entry per call. If this fails
 * because you moved or added a call, copy the received list here.
 */
const CALL_SITES: Record<string, string[]> = {
  queueReceipt: [
    "app/api/webhooks/stripe/route.ts > applyPlanCheckout.$transaction()",
  ],
  queueEndedNotice: [
    "app/api/webhooks/stripe/route.ts > endBasePlan.end",
  ],
  resendUnsentEndedNotices: [
    "app/api/cron/retry-failed-webhooks/route.ts > GET.runCronJob().run()",
  ],
  resendUnsentReceipts: [
    "app/api/cron/retry-failed-webhooks/route.ts > GET.runCronJob().run()",
  ],
  sendInviteEmail: [
    "app/api/team/invites/[id]/resend/route.ts > POST.withIdempotency().{send}",
    "app/api/team/invites/route.ts > POST.withIdempotency().{send}",
    "app/api/team/invites/route.ts > POST.withIdempotency().{send}",
  ],
  sendPasswordResetEmail: ["app/api/auth/forgot-password/route.ts > POST.{send}"],
  sendPaymentFailedEmail: [
    "lib/billing/subscription-notice.ts > tellHolderPaymentFailed.deliver().{send}",
  ],
  sendPricingSetupReminderEmail: [
    "lib/cron/pricing-setup-reminders.ts > sendPricingSetupReminders.{send}",
  ],
  sendPulseUpdateEmail: [
    "lib/pulse/dispatcher.ts > dispatchPulseNotification",
    "lib/pulse/review-ask.ts > dispatchReviewAskNotification",
  ],
  sendReceipt: [
    "app/api/webhooks/stripe/route.ts > handleCheckoutCompleted",
  ],
  sendSignedFormEmail: [
    "app/api/authority-forms/[id]/send-completed/route.ts > POST.withIdempotency().map().{send}",
    "lib/authority-forms/notify-signatory-copy.ts > notifySignatoryOfSignedCopy",
  ],
  sendSubscriptionActivatedEmail: [
    "lib/billing/subscription-receipt.ts > deliver.{send}",
  ],
  sendSubscriptionCancelledEmail: [
    "lib/billing/subscription-notice.ts > sendEndedNotice.deliver().{send}",
  ],
  sendSupportReplyEmail: ["app/api/support/tickets/[id]/reply/route.ts > POST.{send}"],
  sendTrialExpiringEmail: ["lib/cron/trial-reminders.ts > sendTrialReminders.{send}"],
  sendWelcomeEmail: [
    "app/api/auth/google-signin/route.ts > POST.{send}",
    "app/api/auth/register/route.ts > POST.{send}",
    "app/api/setup/activate/route.ts > POST",
  ],
  sendWinbackEmail: ["lib/cron/winback.ts > sendWinback.{send}"],
  tellHolderPaymentFailed: ["app/api/webhooks/stripe/route.ts > POST"],
  tellHolderSubscriptionEnded: [
    "app/api/webhooks/stripe/route.ts > endBasePlan",
  ],
};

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

/** Every call in this file: what it resolves to, and where it is written. */
function callsIn(
  program: ts.Program,
  file: ts.SourceFile,
): { target: ts.Node; where: string }[] {
  const checker = program.getTypeChecker();
  const calls: { target: ts.Node; where: string }[] = [];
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

  /**
   * The functions, classes and namespaces a node is written in, outermost
   * first. A function that is a member of an object is written {name}.
   */
  const enclosing = (node: ts.Node): string => {
    const names: string[] = [];
    for (let n = node.parent; n && !ts.isSourceFile(n); n = n.parent) {
      if (ts.isClassLike(n)) names.unshift(n.name?.text ?? "(class)");
      if (ts.isModuleDeclaration(n)) names.unshift(`namespace ${n.name.text}`);
      if (!ts.isFunctionLike(n)) continue;
      const own = n.name ?? (ts.isVariableDeclaration(n.parent) ||
        ts.isPropertyAssignment(n.parent) ||
        ts.isPropertyDeclaration(n.parent)
        ? n.parent.name
        : undefined);
      const inObject =
        ts.isObjectLiteralExpression(n.parent) || ts.isPropertyAssignment(n.parent);
      if (own) names.unshift(inObject ? `{${own.getText(file)}}` : own.getText(file));
      else if (ts.isCallExpression(n.parent) && n.parent.expression !== n) {
        const callee = n.parent.expression;
        const name = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
        names.unshift(`${ts.isIdentifier(name) ? name.text : "(call)"}()`);
      } else names.unshift("(function)");
    }
    return names.join(".") || "(module)";
  };

  const visit = (node: ts.Node): void => {
    const start = node.getStart(file);
    if (unreachable.some(([from, to]) => start >= from && start < to)) return;
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
      if (ts.isIdentifier(name)) {
        const where = `${file.fileName.slice(1)} > ${enclosing(node)}`;
        for (const target of new Set(declarationsOf(name))) {
          calls.push({ target, where });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(file, visit);
  return calls;
}

const isTest = (path: string) =>
  /(^|\/)__tests__\/|\.(test|spec)\.[cm]?[jt]sx?$/.test(path);

/** Every wanted export of `own`, with the places that call it. */
function callSites(
  own: Source,
  name: RegExp,
  sources: Source[],
): Record<string, string[]> {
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
  const found: Record<string, string[]> = Object.fromEntries(
    wanted.map((n) => [n, []]),
  );
  for (const { path } of candidates) {
    for (const { target, where } of callsIn(program, program.getSourceFile(`/${path}`)!)) {
      const exported = declared.get(target);
      if (exported) found[exported].push(where);
    }
  }
  for (const list of Object.values(found)) list.sort();
  return found;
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
  const sitesOf = ({ file, name }: (typeof GUARDED)[number]) => {
    const own = tree.find((s) => s.path === file);
    return own ? callSites(own, name, tree) : {};
  };
  const actual: Record<string, string[]> = Object.assign({}, ...GUARDED.map(sitesOf));

  it.each(GUARDED)("$file is read, and its exports are found", (guarded) => {
    expect(Object.keys(sitesOf(guarded)).length).toBeGreaterThan(0);
  });

  it("the register is exactly what the code calls", () => {
    expect(
      actual,
      "a call was deleted, moved or added: restore it, or change CALL_SITES in this commit",
    ).toEqual(CALL_SITES);
  });

  it("only an allow-listed sender has no caller, and the allow-list is not stale", () => {
    expect(
      Object.keys(actual).filter((n) => actual[n].length === 0),
      "nothing sends these messages: restore the call, or delete the sender",
    ).toEqual(Object.keys(ALLOWED_WITHOUT_CALLER));
  });
});

describe("the guard itself", () => {
  const own: Source = {
    path: "lib/email.ts",
    text: "export async function sendA() {}\nexport const sendB = () => 1;\nfunction sendC() {}\nexport { sendC };\nsendA();",
  };
  const IMPORT = 'import { sendA, sendB, sendC } from "@/lib/email";\n';
  const CALLS = "sendA(); sendB(); sendC();";
  const run = (text: string, path = "app/x.ts") =>
    callSites(own, /^send/, [own, { path, text }]);
  const at = (where: string, path = "app/x.ts") => {
    const site = [`${path} > ${where}`];
    return { sendA: site, sendB: site, sendC: site };
  };
  const NOWHERE = { sendA: [], sendB: [], sendC: [] };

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
    ["code after a return", `${IMPORT}export function f() { return; ${CALLS} }`],
    ["a branch that is always false", `${IMPORT}export function f() { if (false) { ${CALLS} } }`],
  ])("does not count %s", (_name, text) => {
    expect(run(text)).toEqual(NOWHERE);
  });

  it.each(["app/__tests__/x.ts", "app/x.test.ts"])("does not count a test: %s", (path) => {
    expect(run(IMPORT + CALLS, path)).toEqual(NOWHERE);
  });

  it("does not count the own file", () => {
    expect(run("")).toEqual(NOWHERE);
  });

  it.each([
    ["plain", IMPORT + CALLS, "(module)"],
    ["aliased", 'import { sendA as a, sendB as b, sendC as c } from "@/lib/email"; a(); b(); c();', "(module)"],
    ["namespaced", 'import * as email from "@/lib/email"; email.sendA(); email.sendB(); email.sendC();', "(module)"],
    ["relative", `import { sendA, sendB, sendC } from "../lib/email";\n${CALLS}`, "(module)"],
    ["destructured from a dynamic import", `export async function f() { const { sendA: a, sendB, sendC } = await import("@/lib/email"); a(); sendB(); sendC(); }`, "f"],
    ["on a dynamic import", `export async function f() { const m = await import("@/lib/email"); m.sendA(); (await import("@/lib/email")).sendB(); m.sendC(); }`, "f"],
    ["in a then", 'import("@/lib/email").then((m) => { m.sendA(); m.sendB(); m.sendC(); });', "then()"],
    ["in a callback", `${IMPORT}export function f(run: (g: () => void) => void) { run(() => { ${CALLS} }); }`, "f.run()"],
    ["in a property of a call's options", `${IMPORT}export function f(run: (o: object) => void) { run({ send: () => { ${CALLS} } }); }`, "f.{send}"],
    ["in a default export", `${IMPORT}export default async function () { ${CALLS} }`, "(function)"],
  ])("finds a call and says where it is: %s", (_name, text, where) => {
    expect(run(text)).toEqual(at(where));
  });

  // The register says the call is in f. The real call is gone, and one that
  // nobody runs is left somewhere else. Every one has another address, so the
  // register no longer matches. No form needs a rule of its own.
  it.each([
    ["nothing", ""],
    ["a function", `function dead() { ${CALLS} }`],
    ["an arrow function", `const dead = () => { ${CALLS} };`],
    ["two functions calling each other", `function a() { b(); ${CALLS} } function b() { a(); }`],
    ["a class method", `class Dead { f() { ${CALLS} } }`],
    ["a class method named like the class", `class f { f() { ${CALLS} } }`],
    ["a static method", `class Dead { static f() { ${CALLS} } }`],
    ["a class property", `class Dead { f = () => { ${CALLS} }; }`],
    ["a constructor", `class Dead { constructor() { ${CALLS} } }`],
    ["a getter", `class Dead { get f() { ${CALLS} return 1; } }`],
    ["an anonymous class", `const Dead = class { f() { ${CALLS} } };`],
    ["an object method", `const dead = { f() { ${CALLS} } };`],
    ["an object property", `const dead = { f: () => { ${CALLS} } };`],
    ["a nested object", `const dead = { a: { f() { ${CALLS} } } };`],
    ["a namespace", `namespace dead { export function f() { ${CALLS} } }`],
    ["a nested function", `export function f() { const dead = () => { ${CALLS} }; }`],
    ["a function in an array", `export function f() { return [() => { ${CALLS} }]; }`],
    ["a function that is only an expression", `export function f() { void (() => { ${CALLS} }); }`],
    ["another exported function", `export function g() { ${CALLS} }`],
  ])("a call left in %s does not match the register", (_name, text) => {
    expect(run(`${IMPORT}${text}`)).not.toEqual(at("f"));
    expect(run(`${IMPORT}export function f() { ${CALLS} }`)).toEqual(at("f"));
  });

  it("another file does not match the register", () => {
    const text = `${IMPORT}export function f() { ${CALLS} }`;
    expect(run(text, "app/y.ts")).not.toEqual(at("f"));
  });

  it("lists every call: one of two deleted does not match the register", () => {
    const f = (body: string) => run(`${IMPORT}export function f() { ${body} }`);
    expect(f("sendA(); sendA();").sendA).toEqual(["app/x.ts > f", "app/x.ts > f"]);
    expect(f("sendA();").sendA).toEqual(["app/x.ts > f"]);
  });

  it("lists one sender at a time", () => {
    expect(run(`${IMPORT}sendB();`)).toEqual({ ...NOWHERE, sendB: ["app/x.ts > (module)"] });
  });
});
