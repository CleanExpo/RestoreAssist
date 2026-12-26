/**
 * A transaction holds one database connection. A lookup such as `ownRecords`
 * or `getOrganizationOwner` without the transaction's client asks the pool for
 * another, so a few saves at once can use up the pool and wait on each other.
 * Inside `$transaction(async (tx) ...`, or a callback handed to a function that
 * runs it in one, the call must pass the client. So must a call to any function
 * that leads to those lookups.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import ts from "typescript";

/** Position of the client argument, or -1 for a function that takes none. */
type ClientArg = Map<string, number>;
type Source = { name: string; text: string };
type Call = {
  callee: string;
  args: string[];
  line: number;
  /** The enclosing transaction's client, or null outside one. */
  client: string | null;
  within: { name: string; params: string[] } | null;
};

function sourceFiles(dir: string): Source[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === "__tests__" || e.name === "node_modules") return [];
    const path = join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(e.name) ? [{ name: path, text: readFileSync(path, "utf8") }] : [];
  });
}

const isInline = (n?: ts.Node): n is ts.ArrowFunction | ts.FunctionExpression =>
  !!n && (ts.isArrowFunction(n) || ts.isFunctionExpression(n));

const isObject = (n?: ts.Node): n is ts.ObjectLiteralExpression => !!n && ts.isObjectLiteralExpression(n);

/** `client ?? prisma` passes `client`. */
const clientText = (n: ts.Node) =>
  ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
    ? n.left.getText()
    : n.getText();

/**
 * Every call in a file, with imports under their original names. `runners` are
 * the functions that run a callback inside a transaction, and `handedOver` the
 * named functions given to one as that callback; new ones are added to both.
 */
function callsIn(
  { name, text }: Source,
  runners: Set<string>,
  handedOver: Set<string>,
): { calls: Call[]; known: Set<string> } {
  // A function that is not exported is only itself in its own file, so another
  // file's function of the same name is not mistaken for it.
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  const exported = new Set<string>();
  const declared = new Set<string>();
  const classes = new Set<string>();
  const list = (node: ts.Node) => {
    if (ts.isExportSpecifier(node)) exported.add((node.propertyName ?? node.name).text);
    if (ts.isClassDeclaration(node) && node.name) classes.add(node.name.text);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && isObject(node.initializer)) {
      classes.add(node.name.text);
    }
    const isFunction =
      ts.isFunctionDeclaration(node) ||
      (ts.isVariableDeclaration(node) && isInline(node.initializer));
    if (isFunction && node.name && ts.isIdentifier(node.name)) {
      declared.add(node.name.text);
      if (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Export) exported.add(node.name.text);
    }
    ts.forEachChild(node, list);
  };
  list(file);
  const nameOf = (fn: string) => (declared.has(fn) && !exported.has(fn) ? `${name}#${fn}` : fn);
  const original = new Map<string, string>();
  const namespaces = new Set<string>();
  const known = new Set<string>();
  const calls: Call[] = [];
  /** `const db = client ?? prisma` stands for `client`. */
  const standsFor = new Map<string, string>();

  let className = "";

  const visit = (node: ts.Node, client: string | null, within: Call["within"]) => {
    if (ts.isImportSpecifier(node)) {
      const from = (node.propertyName ?? node.name).text;
      original.set(node.name.text, from);
      known.add(from);
    }
    if (ts.isNamespaceImport(node)) namespaces.add(node.name.text);
    // `const { ownRecords } = await import(...)` and `const own = await import(...)`.
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      ts.isAwaitExpression(node.initializer) &&
      ts.isCallExpression(node.initializer.expression) &&
      node.initializer.expression.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      if (ts.isIdentifier(node.name)) namespaces.add(node.name.text);
      else {
        for (const item of node.name.elements) {
          if (!ts.isBindingElement(item)) continue;
          const from = (item.propertyName ?? item.name).getText();
          original.set(item.name.getText(), from);
          known.add(from);
        }
      }
    }
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      ts.isBinaryExpression(node.initializer) &&
      node.initializer.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
    ) {
      standsFor.set(node.name.getText(), node.initializer.left.getText());
    }
    // `const mine = ownRecords`, `const mine = own.ownRecords` and `const { ownRecords: mine } = own`.
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const from = node.initializer;
      const isNamespace = (n: ts.Node) => ts.isIdentifier(n) && namespaces.has(n.text);
      const rename = (to: string, name: string) => {
        original.set(to, name);
        known.add(name);
      };
      if (ts.isIdentifier(node.name)) {
        if (ts.isIdentifier(from) && (original.has(from.text) || declared.has(from.text))) {
          rename(node.name.text, original.get(from.text) ?? nameOf(from.text));
        } else if (ts.isPropertyAccessExpression(from) && isNamespace(from.expression)) {
          rename(node.name.text, from.name.text);
        }
      } else if (ts.isObjectBindingPattern(node.name) && isNamespace(from)) {
        for (const item of node.name.elements) {
          rename(item.name.getText(), (item.propertyName ?? item.name).getText());
        }
      }
    }
    let fn: ts.FunctionLikeDeclaration | null = null;
    let fnName = "";
    if (ts.isFunctionDeclaration(node) && node.name) {
      fn = node;
      fnName = node.name.text;
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      isInline(node.initializer)
    ) {
      fn = node.initializer;
      fnName = node.name.text;
    } else if (ts.isMethodDeclaration(node) && ts.isClassDeclaration(node.parent)) {
      fn = node;
      className = node.parent.name?.text ?? "";
      fnName = `${className}.${node.name.getText()}`;
    } else if (
      // `const reports = { save() {}, load: () => {} }` is called like a class.
      isObject(node.parent) &&
      ts.isVariableDeclaration(node.parent.parent) &&
      (ts.isMethodDeclaration(node) || (ts.isPropertyAssignment(node) && isInline(node.initializer)))
    ) {
      fn = ts.isMethodDeclaration(node) ? node : (node.initializer as ts.ArrowFunction);
      className = node.parent.parent.name.getText();
      fnName = `${className}.${node.name.getText()}`;
    }
    if (fn) {
      known.add(nameOf(fnName));
      if (handedOver.has(nameOf(fnName))) {
        client = fn.parameters[0]?.name.getText() ?? "(no client)";
      }
      within = { name: nameOf(fnName), params: fn.parameters.map((p) => p.name.getText()) };
    }
    if (ts.isCallExpression(node)) {
      const target = node.expression;
      let callee = "";
      if (ts.isIdentifier(target)) {
        callee = original.get(target.text) ?? nameOf(target.text);
        if (client && within?.params.includes(target.text)) runners.add(within.name);
      } else if (
        ts.isPropertyAccessExpression(target) &&
        ts.isIdentifier(target.expression) &&
        namespaces.has(target.expression.text)
      ) {
        callee = target.name.text;
        known.add(callee);
      } else if (ts.isPropertyAccessExpression(target)) {
        // `Reports.save()` and, inside the class, `this.save()`.
        const on = target.expression;
        const owner =
          on.kind === ts.SyntaxKind.ThisKeyword
            ? className
            : ts.isIdentifier(on) && (classes.has(on.text) || original.has(on.text))
              ? (original.get(on.text) ?? on.text)
              : "";
        if (owner) {
          callee = `${owner}.${target.name.text}`;
          known.add(callee);
        }
      }
      if (callee) {
        calls.push({
          callee,
          args: node.arguments.map(clientText),
          line: file.getLineAndCharacterOfPosition(node.getStart()).line + 1,
          client,
          within,
        });
      }
      const runs =
        (ts.isPropertyAccessExpression(target) && target.name.text === "$transaction") ||
        (runners.has(callee) && known.has(callee));
      visit(target, client, within);
      for (const arg of node.arguments) {
        const own = runs && isInline(arg);
        if (runs && ts.isIdentifier(arg)) handedOver.add(original.get(arg.text) ?? nameOf(arg.text));
        visit(arg, own ? (arg.parameters[0]?.name.getText() ?? "(no client)") : client, within);
      }
      return;
    }
    ts.forEachChild(node, (child) => visit(child, client, within));
  };
  visit(file, null, null);
  for (const call of calls) {
    call.args = call.args.map((arg) => standsFor.get(arg) ?? arg);
  }
  return { calls, known };
}

/** Lines that reach one of the lookups inside a transaction without its client. */
function callsOutsideTheirTransaction(sources: Source[]): string[] {
  const clientArg: ClientArg = new Map([
    ["ownRecords", 1],
    ["ownsRecord", 2],
    ["ownRecordsSql", -1],
    ["getOrganizationOwner", 1],
    ["getMembershipStart", 3],
    ["ownLeftWindow", 2],
  ]);
  const runners = new Set<string>();
  let files: (Source & ReturnType<typeof callsIn>)[] = [];
  const handedOver = new Set<string>();
  for (let before = -1; before !== runners.size + handedOver.size; ) {
    before = runners.size + handedOver.size;
    files = sources.map((source) => ({ ...source, ...callsIn(source, runners, handedOver) }));
  }

  // Follow the functions that call these, until nothing changes. One call
  // without the client is enough to make its function one that takes none.
  for (let changed = true; changed; ) {
    changed = false;
    for (const { calls, known } of files) {
      for (const { callee, args, client, within } of calls) {
        const position = clientArg.get(callee);
        if (position === undefined || client || !within || !known.has(callee)) continue;
        const passed = position >= 0 ? args[position] : undefined;
        const next = passed ? within.params.indexOf(passed) : -1;
        const now = clientArg.get(within.name);
        if (now === -1 || now === next) continue;
        clientArg.set(within.name, now === undefined ? next : -1);
        changed = true;
      }
    }
  }

  return files.flatMap(({ name, calls, known }) =>
    calls
      .filter(({ callee, args, client }) => {
        const position = clientArg.get(callee);
        return client && position !== undefined && known.has(callee) && args[position] !== client;
      })
      .map(({ line }) => `${name}:${line}`),
  );
}

const IMPORT = 'import { ownRecords, ownsRecord } from "@/lib/auth/own-records";\n';

it("finds a call that leaves its transaction", () => {
  const text = `${IMPORT}
    await ownRecords(id);
    await prisma.$transaction(async (tx) => {
      await ownRecords(id, tx);
      await ownsRecord(id, row, tx);
      await ownRecords (id);
    });`;
  expect(callsOutsideTheirTransaction([{ name: "x.ts", text }])).toEqual(["x.ts:7"]);
});

it("finds one behind another name or another function", () => {
  const wrapper = `${IMPORT}
    export async function mine(id: string) { return ownRecords(id); }
    export const within = async (id: string, db = prisma) => ownRecords(id, db);`;
  const text = `
    import { ownRecords as own } from "@/lib/auth/own-records";
    import { mine, within } from "./wrapper";
    await prisma.$transaction(async (tx) => {
      await own(id);
      await mine(id);
      await within(id);
      await own(id, tx);
      await within(id, tx);
    });`;
  expect(
    callsOutsideTheirTransaction([
      { name: "wrapper.ts", text: wrapper },
      { name: "x.ts", text },
    ]),
  ).toEqual(["x.ts:5", "x.ts:6", "x.ts:7"]);
});

it("finds a function that passes the client only some of the time", () => {
  const wrapper = `${IMPORT}
    export async function both(id: string, db = prisma) {
      await ownRecords(id, db);
      await ownRecords(id);
    }`;
  const text = `
    import { both } from "./wrapper";
    await prisma.$transaction(async (tx) => {
      await both(id, tx);
    });`;
  expect(
    callsOutsideTheirTransaction([
      { name: "wrapper.ts", text: wrapper },
      { name: "x.ts", text },
    ]),
  ).toEqual(["x.ts:4"]);
});

it("finds one through a namespace import", () => {
  const text = `
    import * as own from "@/lib/auth/own-records";
    await prisma.$transaction(async (tx) => {
      await own.ownRecords(id, tx);
      await own.ownRecords(id);
    });`;
  expect(callsOutsideTheirTransaction([{ name: "x.ts", text }])).toEqual(["x.ts:5"]);
});

it("finds one behind an import made at run time", () => {
  const text = `
    const { ownRecords: mine } = await import("@/lib/auth/own-records");
    const own = await import("@/lib/auth/own-records");
    await prisma.$transaction(async (tx) => {
      await mine(id, tx);
      await mine(id);
      await own.ownRecords(id);
    });`;
  expect(callsOutsideTheirTransaction([{ name: "x.ts", text }])).toEqual(["x.ts:6", "x.ts:7"]);
});

it("finds one given a second name", () => {
  const text = `${IMPORT}
    import * as own from "@/lib/auth/own-records";
    const mine = ownRecords;
    const again = mine;
    const member = own.ownRecords;
    const { ownRecords: picked } = own;
    await prisma.$transaction(async (tx) => {
      await mine(id, tx);
      await mine(id);
      await again(id);
      await member(id);
      await picked(id);
    });`;
  expect(callsOutsideTheirTransaction([{ name: "x.ts", text }])).toEqual(["x.ts:10", "x.ts:11", "x.ts:12", "x.ts:13"]);
});

it("finds one in a callback that another function runs in a transaction", () => {
  const runner = `
    export async function locked(id: string, work: (tx: Tx) => Promise<void>) {
      return prisma.$transaction(async (tx) => { await work(tx); });
    }`;
  const text = `
    import { getOrganizationOwner } from "@/lib/organization-credits";
    import { locked } from "./runner";
    await locked(id, async (tx) => {
      await getOrganizationOwner(id, tx);
      await getOrganizationOwner(id);
    });
    await locked(id, () => getOrganizationOwner(id));`;
  expect(
    callsOutsideTheirTransaction([
      { name: "x.ts", text },
      { name: "runner.ts", text: runner },
    ]),
  ).toEqual(["x.ts:6", "x.ts:8"]);
});

it("finds one in a named function handed to a transaction", () => {
  const text = `${IMPORT}
    async function save(tx: Tx) {
      await ownRecords(id, tx);
      await ownRecords(id);
    }
    await prisma.$transaction(save);`;
  expect(callsOutsideTheirTransaction([{ name: "x.ts", text }])).toEqual(["x.ts:5"]);
});

it("finds one behind a class method", () => {
  const service = `${IMPORT}
    export class Reports {
      static async mine(id: string) { return ownRecords(id); }
      async all(id: string) { return this.own(id); }
      async own(id: string) { return ownRecords(id); }
      async save(id: string) {
        await prisma.$transaction(async (tx) => { await this.all(id); });
      }
    }`;
  const text = `
    import { Reports } from "./service";
    await prisma.$transaction(async (tx) => {
      await Reports.mine(id);
    });`;
  expect(
    callsOutsideTheirTransaction([
      { name: "service.ts", text: service },
      { name: "x.ts", text },
    ]),
  ).toEqual(["service.ts:8", "x.ts:4"]);
});

it("finds one behind an object's function", () => {
  const text = `${IMPORT}
    const jobs = {
      read: () => ownRecords(id),
      all() { return this.read(); },
      within: (db: Tx) => ownRecords(id, db),
    };
    await prisma.$transaction(async (db) => {
      await jobs.read();
      await jobs.all();
      await jobs.within(db);
    });`;
  expect(callsOutsideTheirTransaction([{ name: "x.ts", text }])).toEqual(["x.ts:9", "x.ts:10"]);
});

it("accepts the client with the shared one as a fallback", () => {
  const text = `${IMPORT}
    await prisma.$transaction(async (tx) => {
      const db = tx ?? prisma;
      await ownRecords(id, tx ?? prisma);
      await ownRecords(id, db);
      await ownRecords(id, other ?? tx);
    });`;
  expect(callsOutsideTheirTransaction([{ name: "x.ts", text }])).toEqual(["x.ts:7"]);
});

it("follows a client that falls back to the shared one", () => {
  const wrapper = `
    import { getOrganizationOwner } from "@/lib/organization-credits";
    export async function charge(id: string, client?: Tx) {
      const db = client ?? prisma;
      return getOrganizationOwner(id, db);
    }`;
  const text = `
    import { charge } from "./wrapper";
    await prisma.$transaction(async (tx) => {
      await charge(id, tx);
      await charge(id);
    });`;
  expect(
    callsOutsideTheirTransaction([
      { name: "wrapper.ts", text: wrapper },
      { name: "x.ts", text },
    ]),
  ).toEqual(["x.ts:5"]);
});

/** The internal pilot assessment, which #2986 changes. Remove this once it has merged. */
const PILOT_ASSESSMENT = "app/api/inspections/[id]/assessments/[type]/generate/route.ts:";

it("no route or library does", () => {
  expect(
    callsOutsideTheirTransaction([...sourceFiles("app"), ...sourceFiles("lib")])
      .filter((call) => !call.startsWith(PILOT_ASSESSMENT)),
  ).toEqual([]);
}, 60_000);
