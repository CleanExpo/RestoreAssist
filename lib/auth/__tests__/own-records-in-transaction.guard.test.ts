/**
 * A transaction holds one database connection. `ownRecords` without the
 * transaction's client asks the pool for another, so a few saves at once can
 * use up the pool and wait on each other. Inside `$transaction(async (tx) ...`
 * the call must pass the client.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import ts from "typescript";

const HELPERS = new Set(["ownRecords", "ownsRecord"]);
const CLIENT_ARG: Record<string, number> = { ownRecords: 1, ownsRecord: 2 };

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === "__tests__" || e.name === "node_modules") return [];
    const path = join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(e.name) ? [path] : [];
  });
}

/** Lines that call a helper inside a transaction callback without its client. */
function callsOutsideTheirTransaction(name: string, text: string): string[] {
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node, client: string | null) => {
    let inside = client;
    if (ts.isCallExpression(node)) {
      if (
        client &&
        ts.isIdentifier(node.expression) &&
        HELPERS.has(node.expression.text) &&
        node.arguments[CLIENT_ARG[node.expression.text]]?.getText() !== client
      ) {
        const { line } = file.getLineAndCharacterOfPosition(node.getStart());
        found.push(`${name}:${line + 1}`);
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
    ts.forEachChild(node, (child) => visit(child, inside));
  };
  visit(file, null);
  return found;
}

it("finds a call that leaves its transaction", () => {
  const text = `
    await ownRecords(id);
    await prisma.$transaction(async (tx) => {
      await ownRecords(id, tx);
      await ownsRecord(id, row, tx);
      await ownRecords(id);
    });`;
  expect(callsOutsideTheirTransaction("x.ts", text)).toEqual(["x.ts:6"]);
});

it("no route or library does", () => {
  const files = [...sourceFiles("app"), ...sourceFiles("lib")];
  const found = files.flatMap((path) => {
    const text = readFileSync(path, "utf8");
    return text.includes("$transaction") && /own(Records|sRecord)\(/.test(text)
      ? callsOutsideTheirTransaction(path, text)
      : [];
  });
  expect(found).toEqual([]);
});
