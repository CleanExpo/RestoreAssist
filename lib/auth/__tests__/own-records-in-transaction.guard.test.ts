/**
 * A transaction holds one database connection. `ownRecords` without the
 * transaction's client asks the pool for another, so a few saves at once can
 * use up the pool and wait on each other. Inside `$transaction(async (tx) ...`
 * the call must pass the client, and so must a call to any function that leads
 * to `ownRecords`.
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

/** Every plain call in a file, with imports under their original names. */
function callsIn({ name, text }: Source): { calls: Call[]; known: Set<string> } {
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  const original = new Map<string, string>();
  const known = new Set<string>();
  const calls: Call[] = [];

  const visit = (node: ts.Node, client: string | null, within: Call["within"]) => {
    if (ts.isImportSpecifier(node)) {
      const from = (node.propertyName ?? node.name).text;
      original.set(node.name.text, from);
      known.add(from);
    }
    let fn: ts.FunctionLikeDeclaration | null = null;
    let fnName = "";
    if (ts.isFunctionDeclaration(node) && node.name) {
      fn = node;
      fnName = node.name.text;
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      fn = node.initializer;
      fnName = node.name.text;
    }
    if (fn) {
      known.add(fnName);
      within = { name: fnName, params: fn.parameters.map((p) => p.name.getText()) };
    }
    let inside = client;
    if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression)) {
        calls.push({
          callee: original.get(node.expression.text) ?? node.expression.text,
          args: node.arguments.map((a) => a.getText()),
          line: file.getLineAndCharacterOfPosition(node.getStart()).line + 1,
          client,
          within,
        });
      }
      const [callback] = node.arguments;
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "$transaction" &&
        callback &&
        (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))
      ) {
        inside = callback.parameters[0]?.name.getText() ?? "(no client)";
      }
    }
    ts.forEachChild(node, (child) => visit(child, inside, within));
  };
  visit(file, null, null);
  return { calls, known };
}

/** Lines that reach `ownRecords` inside a transaction without its client. */
function callsOutsideTheirTransaction(sources: Source[]): string[] {
  const clientArg: ClientArg = new Map([
    ["ownRecords", 1],
    ["ownsRecord", 2],
    ["ownRecordsSql", -1],
  ]);
  const files = sources.map((source) => ({ ...source, ...callsIn(source) }));

  // Follow the functions that call these, until no more turn up.
  for (let before = -1; before !== clientArg.size; ) {
    before = clientArg.size;
    for (const { calls, known } of files) {
      for (const { callee, args, client, within } of calls) {
        const position = clientArg.get(callee);
        if (position === undefined || client || !within || !known.has(callee)) continue;
        if (clientArg.has(within.name)) continue;
        const passed = position >= 0 ? args[position] : undefined;
        clientArg.set(within.name, passed ? within.params.indexOf(passed) : -1);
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

it("no route or library does", () => {
  expect(
    callsOutsideTheirTransaction([...sourceFiles("app"), ...sourceFiles("lib")]),
  ).toEqual([]);
}, 60_000);
