/**
 * RA-9362 - a reading saved live can be held up by weak signal and arrive after
 * a newer one. Every screen that saves one must send the time Save was pressed.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";

const SAVES = /^`\/api\/inspections\/\$\{[^}]+\}\/(?:moisture|environmental)`$/;

/** Each place that posts a reading, and whether that request's own headers carry the time. */
function readingSaves(file: string, code: string): boolean[] {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const named = (node: ts.ObjectLiteralExpression, name: string) =>
    node.properties.find(
      (p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText() === name,
    )?.initializer;
  const found: boolean[] = [];
  /** The fetch (or sendAs) that uses this address, given to it directly or by name in the same block. */
  const requestOf = (address: ts.Node): ts.CallExpression | undefined => {
    if (ts.isCallExpression(address.parent)) return address.parent;
    if (!ts.isVariableDeclaration(address.parent)) return undefined;
    const name = address.parent.name.getText();
    let hit: ts.CallExpression | undefined;
    const look = (node: ts.Node) => {
      if (ts.isCallExpression(node) && node.arguments[0]?.getText() === name && /^(fetch|sendAs\(.*\))$/s.test(node.expression.getText())) hit = node;
      ts.forEachChild(node, look);
    };
    look(ts.findAncestor(address, ts.isBlock) ?? source);
    return hit;
  };
  const visit = (node: ts.Node) => {
    if (ts.isTemplateExpression(node) && SAVES.test(node.getText())) {
      const options = requestOf(node)?.arguments.find((a): a is ts.ObjectLiteralExpression =>
        ts.isObjectLiteralExpression(a),
      );
      const headers = options && named(options, "headers");
      found.push(
        Boolean(
          headers &&
            ts.isObjectLiteralExpression(headers) &&
            headers.properties.some(
              (p) => ts.isSpreadAssignment(p) && p.expression.getText().startsWith("takenAtHeader("),
            ),
        ),
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

it("only the request's own headers count", () => {
  const save = (options: string) => readingSaves("a.tsx", "fetch(`/api/inspections/${id}/moisture`, " + options + ");");
  expect(save("{ headers: { ...takenAtHeader(taken) }, body }")).toEqual([true]);
  expect(save("{ headers: {}, body: JSON.stringify({ headers: { ...takenAtHeader(taken) } }) }")).toEqual([false]);
  expect(save("{ body }")).toEqual([false]);
  const named = (options: string) =>
    readingSaves("a.tsx", "async () => { const url = `/api/inspections/${id}/moisture`; await fetch(url, " + options + "); }");
  expect(named("{ headers: { ...takenAtHeader(taken) } }")).toEqual([true]);
  expect(named("{ headers: {} }")).toEqual([false]);
});

it("every screen that saves a reading sends when it was taken", () => {
  const files = execFileSync("git", ["ls-files", "-z", "--", "app/**/*.tsx", "components/**/*.tsx"], {
    encoding: "utf8",
  })
    .split("\0")
    .filter((file) => file && !file.includes("__tests__"));
  const savers = files
    .map((file) => ({ file, saves: readingSaves(file, readFileSync(file, "utf8")) }))
    .filter(({ saves }) => saves.length > 0);
  expect(savers.length).toBeGreaterThanOrEqual(4);
  expect(savers.filter(({ saves }) => saves.includes(false))).toEqual([]);
});
