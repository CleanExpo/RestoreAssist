/**
 * A transaction holds one database connection. A lookup such as `ownRecords`
 * or `getOrganizationOwner` without the transaction's client asks the pool for
 * another, so a few saves at once can use up the pool and wait on each other.
 * Inside `$transaction(async (tx) ...`, or a callback handed to a function that
 * runs it in one, the call must pass the client. So must a call to any function
 * that leads to those lookups.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { expect, it } from "vitest";
import ts from "typescript";

type Source = { name: string; text: string };
/** A function's own declaration: what a call resolves to, whatever name it goes by. */
type Fn = ts.SignatureDeclaration;
type Call = {
  callee: Fn;
  args: string[];
  line: number;
  file: string;
  /** The enclosing transaction's client, or null outside one. */
  client: string | null;
  within: Fn | null;
};

/** The lookups, and the position of the client argument (-1: takes none). */
const LOOKUPS: Record<string, Record<string, number>> = {
  "lib/auth/own-records.ts": { ownRecords: 1, ownsRecord: 2, ownRecordsSql: -1 },
  "lib/auth/assert-tenancy.ts": { ownLeftWindow: 2 },
  "lib/organization-credits.ts": { getOrganizationOwner: 1, getMembershipStart: 3 },
};

function sourceFiles(dir: string): Source[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === "__tests__" || e.name === "node_modules") return [];
    const path = join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(e.name) ? [{ name: path, text: readFileSync(path, "utf8") }] : [];
  });
}

/**
 * TypeScript's own view of these files, so a call is followed to the function
 * it runs through any import, second name, class instance or object. Packages
 * are left out: only our own functions matter here.
 */
function programOf(sources: Source[]): ts.Program {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.Preserve,
    types: [],
    lib: ["lib.es2022.d.ts"],
  };
  const texts = new Map(sources.map((s) => [resolve(s.name), s.text]));
  const host = ts.createCompilerHost(options);
  const { getSourceFile, fileExists } = host;
  host.getSourceFile = (name, target) => {
    const text = texts.get(resolve(name));
    return text === undefined ? getSourceFile(name, target) : ts.createSourceFile(name, text, target, true);
  };
  host.fileExists = (name) => texts.has(resolve(name)) || fileExists(name);
  host.resolveModuleNameLiterals = (names, from) =>
    names.map(({ text }) => {
      const base = text.startsWith("@/") ? resolve(text.slice(2)) : resolve(dirname(from), text);
      const file = text.startsWith("@/") || text.startsWith(".")
        ? [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")].find((f) => texts.has(f))
        : undefined;
      return {
        resolvedModule: file
          ? { resolvedFileName: file, extension: file.endsWith("x") ? ts.Extension.Tsx : ts.Extension.Ts }
          : undefined,
      };
    });
  return ts.createProgram(sources.map((s) => resolve(s.name)), options, host);
}

const isInline = (n?: ts.Node): n is ts.ArrowFunction | ts.FunctionExpression =>
  !!n && (ts.isArrowFunction(n) || ts.isFunctionExpression(n));

/** `client ?? prisma` passes `client`. */
const clientText = (n: ts.Node) =>
  ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
    ? n.left.getText()
    : n.getText();

const paramNames = (fn: Fn) => fn.parameters.map((p) => p.name.getText());

/** Lines that reach one of the lookups inside a transaction without its client. */
function callsOutsideTheirTransaction(sources: Source[]): string[] {
  const program = programOf(sources);
  const checker = program.getTypeChecker();
  const files = sources.map(({ name }) => ({ name, file: program.getSourceFile(resolve(name))! }));

  const resolved = new Map<ts.Node, Fn | undefined>();
  /** The function an expression stands for. */
  const functionOf = (n: ts.Expression): Fn | undefined => {
    if (!resolved.has(n)) {
      resolved.set(n, isInline(n) ? n : checker.getTypeAtLocation(n).getCallSignatures()[0]?.declaration as Fn | undefined);
    }
    return resolved.get(n);
  };

  const clientArg = new Map<Fn, number>();
  for (const { name, file } of files) {
    for (const [lookup, position] of Object.entries(LOOKUPS[name] ?? {})) {
      const fn = file.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === lookup);
      if (fn) clientArg.set(fn as ts.FunctionDeclaration, position);
    }
  }

  /** Functions that run a callback they are given inside a transaction. */
  const runners = new Set<Fn>();
  /** Functions given to a transaction by name. */
  const handedOver = new Set<Fn>();
  let calls: Call[] = [];

  const visitFile = (name: string, file: ts.SourceFile) => {
    /** `const db = client ?? prisma` stands for `client`. */
    const standsFor = new Map<string, string>();
    const found: Call[] = [];
    const visit = (node: ts.Node, client: string | null, within: Fn | null) => {
      if (
        ts.isVariableDeclaration(node) &&
        node.initializer &&
        ts.isBinaryExpression(node.initializer) &&
        node.initializer.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
      ) {
        standsFor.set(node.name.getText(), node.initializer.left.getText());
      }
      // An inline callback belongs to the function around it; anything a name
      // or a property leads to is a function of its own.
      if (ts.isFunctionLike(node) && !(isInline(node) && ts.isCallExpression(node.parent))) {
        if (handedOver.has(node)) client = node.parameters[0]?.name.getText() ?? "(no client)";
        within = node;
      }
      if (ts.isCallExpression(node)) {
        const target = node.expression;
        const callee = functionOf(target);
        if (client && within && ts.isIdentifier(target) && paramNames(within).includes(target.text)) {
          runners.add(within);
        }
        if (callee) {
          found.push({
            callee,
            args: node.arguments.map(clientText),
            line: file.getLineAndCharacterOfPosition(node.getStart()).line + 1,
            file: name,
            client,
            within,
          });
        }
        const runs =
          (ts.isPropertyAccessExpression(target) && target.name.text === "$transaction") ||
          (!!callee && runners.has(callee));
        visit(target, client, within);
        for (const arg of node.arguments) {
          if (runs && isInline(arg)) visit(arg, arg.parameters[0]?.name.getText() ?? "(no client)", within);
          else {
            const given = runs ? functionOf(arg) : undefined;
            if (given) handedOver.add(given);
            visit(arg, client, within);
          }
        }
        return;
      }
      // `tx ? read(tx) : cached()` reads `cached()` only when no client was
      // given, so it says nothing about a caller that gives one.
      if (
        ts.isConditionalExpression(node) &&
        !client &&
        within &&
        ts.isIdentifier(node.condition) &&
        paramNames(within).includes(node.condition.text)
      ) {
        visit(node.whenTrue, client, within);
        visit(node.whenFalse, null, null);
        return;
      }
      ts.forEachChild(node, (child) => visit(child, client, within));
    };
    visit(file, null, null);
    for (const call of found) call.args = call.args.map((arg) => standsFor.get(arg) ?? arg);
    calls.push(...found);
  };
  for (let before = -1; before !== runners.size + handedOver.size; ) {
    before = runners.size + handedOver.size;
    calls = [];
    for (const { name, file } of files) visitFile(name, file);
  }

  // Follow the functions that call these, until nothing changes. One call
  // without the client is enough to make its function one that takes none.
  for (let changed = true; changed; ) {
    changed = false;
    for (const { callee, args, client, within } of calls) {
      const position = clientArg.get(callee);
      if (position === undefined || client || !within) continue;
      const passed = position >= 0 ? args[position] : undefined;
      const next = passed ? paramNames(within).indexOf(passed) : -1;
      const now = clientArg.get(within);
      if (now === -1 || now === next) continue;
      clientArg.set(within, now === undefined ? next : -1);
      changed = true;
    }
  }

  return calls
    .filter(({ callee, args, client }) => {
      const position = clientArg.get(callee);
      return client && position !== undefined && args[position] !== client;
    })
    .map(({ file, line }) => `${file}:${line}`);
}

/** The lookups themselves, for the examples below. */
const EXAMPLE_LOOKUPS: Source[] = [
  {
    name: "lib/auth/own-records.ts",
    text: `export async function ownRecords(id: string, db = prisma) {}
      export async function ownsRecord(id: string, row: object, db = prisma) {}`,
  },
  {
    name: "lib/organization-credits.ts",
    text: "export async function getOrganizationOwner(id: string, db = prisma) {}",
  },
];
const found = (sources: Source[]) => callsOutsideTheirTransaction([...EXAMPLE_LOOKUPS, ...sources]);

const IMPORT = 'import { ownRecords, ownsRecord } from "@/lib/auth/own-records";\n';

it("finds a call that leaves its transaction", () => {
  const text = `${IMPORT}
    await ownRecords(id);
    await prisma.$transaction(async (tx) => {
      await ownRecords(id, tx);
      await ownsRecord(id, row, tx);
      await ownRecords (id);
    });`;
  expect(found([{ name: "x.ts", text }])).toEqual(["x.ts:7"]);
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
    found([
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
    found([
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
  expect(found([{ name: "x.ts", text }])).toEqual(["x.ts:5"]);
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
  expect(found([{ name: "x.ts", text }])).toEqual(["x.ts:6", "x.ts:7"]);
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
  expect(found([{ name: "x.ts", text }])).toEqual(["x.ts:10", "x.ts:11", "x.ts:12", "x.ts:13"]);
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
    found([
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
  expect(found([{ name: "x.ts", text }])).toEqual(["x.ts:5"]);
});

it("finds one in a method handed straight to a transaction", () => {
  const text = `${IMPORT}
    class Reports {
      static async save(tx: Tx) {
        await ownRecords(id, tx);
        await ownRecords(id);
      }
      store = async (tx: Tx) => { await ownRecords(id); };
      async load() { await ownRecords(id); }
    }
    const jobs = {
      async save(tx: Tx) { await ownRecords(id); },
      keep: async (tx: Tx) => { await ownRecords(id, tx); },
    };
    const reports = new Reports();
    await prisma.$transaction(Reports.save);
    await prisma.$transaction(reports.store);
    await prisma.$transaction(reports.load.bind(reports));
    await prisma.$transaction(jobs.save);
    await prisma.$transaction(jobs.keep);`;
  expect(found([{ name: "x.ts", text }])).toEqual(["x.ts:6", "x.ts:8", "x.ts:9", "x.ts:12"]);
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
    found([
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
  expect(found([{ name: "x.ts", text }])).toEqual(["x.ts:9", "x.ts:10"]);
});

it("accepts the client with the shared one as a fallback", () => {
  const text = `${IMPORT}
    await prisma.$transaction(async (tx) => {
      const db = tx ?? prisma;
      await ownRecords(id, tx ?? prisma);
      await ownRecords(id, db);
      await ownRecords(id, other ?? tx);
    });`;
  expect(found([{ name: "x.ts", text }])).toEqual(["x.ts:7"]);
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
    found([
      { name: "wrapper.ts", text: wrapper },
      { name: "x.ts", text },
    ]),
  ).toEqual(["x.ts:5"]);
});

it("accepts a read kept for callers that give no client, and only that one", () => {
  const wrapper = `${IMPORT}
    const cached = (id: string) => ownRecords(id);
    export const either = async (id: string, db?: Tx) => (db ? ownRecords(id, db) : cached(id));
    export const wrongWay = async (id: string, db?: Tx) => (db ? cached(id) : ownRecords(id, db));
    export const other = async (id: string, all: boolean, db?: Tx) => (id.length ? ownRecords(id, db) : cached(id));`;
  const text = `
    import { either, wrongWay, other } from "./wrapper";
    await prisma.$transaction(async (tx) => {
      await either(id, tx);
      await either(id);
      await wrongWay(id, tx);
      await other(id, true, tx);
    });`;
  expect(
    found([
      { name: "wrapper.ts", text: wrapper },
      { name: "x.ts", text },
    ]),
  ).toEqual(["x.ts:5", "x.ts:6", "x.ts:7"]);
});

it("finds one behind an instance, a method taken off an object, and an object's second name", () => {
  const text = `${IMPORT}
    class Store {
      async load() { return ownRecords(id); }
      within = async (db: Tx) => ownRecords(id, db);
    }
    const plain = { load: () => ownRecords(id) };
    const makeStore = () => new Store();
    await prisma.$transaction(async (tx) => {
      const store = new Store();
      await store.load();
      const { load, within: inside } = store;
      await load();
      await inside(tx);
      const same = plain;
      await same.load();
      const again = same;
      const { load: mine } = again;
      await mine();
      await makeStore().load();
      await store.within(tx);
    });`;
  expect(found([{ name: "x.ts", text }])).toEqual(["x.ts:11", "x.ts:13", "x.ts:16", "x.ts:19", "x.ts:20"]);
});

it("finds one behind a field, a list and a returned object", () => {
  const text = `${IMPORT}
    export function reports() { return { read: () => ownRecords(id) }; }
    class Page { store = reports(); }
    const loaders = [() => ownRecords(id)];
    await prisma.$transaction(async (tx) => {
      await new Page().store.read();
      await loaders[0]();
      const { read } = await Promise.resolve(reports());
      await read();
    });`;
  expect(found([{ name: "x.ts", text }])).toEqual(["x.ts:7", "x.ts:8", "x.ts:10"]);
});

it("no route or library does", () => {
  expect(
    callsOutsideTheirTransaction([...sourceFiles("app"), ...sourceFiles("lib")]),
  ).toEqual([]);
}, 120_000);
