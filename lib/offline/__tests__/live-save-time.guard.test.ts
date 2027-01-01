/**
 * RA-9362 - a reading saved live can be held up by weak signal and arrive after
 * a newer one. Every screen that saves one must send the time Save was pressed.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";

const SAVES = /^`\/api\/inspections\/\$\{[^}]+\}\/(?:moisture|environmental)`$/;

/** True when the last thing the request's only headers do is add the time. Anything less plain is refused. */
function sendsTheTime(call: ts.CallExpression): boolean {
  const options = call.arguments[1];
  if (!options || !ts.isObjectLiteralExpression(options)) return false;
  if (options.properties.some((p) => ts.isSpreadAssignment(p))) return false;
  const named = options.properties.filter((p) => /^["']?headers["']?$/.test(p.name?.getText() ?? ""));
  if (named.length !== 1 || !ts.isPropertyAssignment(named[0])) return false;
  const headers = named[0].initializer;
  const last = ts.isObjectLiteralExpression(headers) ? headers.properties.at(-1) : undefined;
  return (
    last !== undefined &&
    ts.isSpreadAssignment(last) &&
    ts.isCallExpression(last.expression) &&
    last.expression.expression.getText() === "takenAtHeader"
  );
}

/** True for `queueWrite({ endpoint, taken, … })`, which keeps the time with the reading until there is signal. */
function keepsTheTime(use: ts.Node): boolean {
  const entry = use.parent;
  return (
    ts.isShorthandPropertyAssignment(use) &&
    ts.isObjectLiteralExpression(entry) &&
    ts.isCallExpression(entry.parent) &&
    entry.parent.expression.getText() === "queueWrite" &&
    !entry.properties.some((p) => ts.isSpreadAssignment(p)) &&
    entry.properties.some((p) => ts.isShorthandPropertyAssignment(p) && p.name.text === "taken")
  );
}

/**
 * Every use of an address that saves a reading, and whether it is a plain
 * request that sends the time. Any other use could send it too, so it is refused.
 */
function readingSaves(file: string, code: string): boolean[] {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const all: ts.Node[] = [];
  const collect = (node: ts.Node) => {
    all.push(node);
    ts.forEachChild(node, collect);
  };
  collect(source);
  const uses = new Set<ts.Node>();
  for (const address of all.filter((node) => ts.isTemplateExpression(node) && SAVES.test(node.getText()))) {
    const named = address.parent;
    if (!ts.isVariableDeclaration(named)) {
      uses.add(address);
      continue;
    }
    const scope = ts.findAncestor(address, ts.isBlock) ?? source;
    const found = all.filter(
      (node) =>
        ts.isIdentifier(node) &&
        node.text === named.name.getText() &&
        node.pos >= scope.pos &&
        node.end <= scope.end &&
        !(ts.isVariableDeclaration(node.parent) && node.parent.name === node) &&
        !(ts.isPropertyAssignment(node.parent) && node.parent.name === node) &&
        !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node),
    );
    for (const use of found.length > 0 ? found : [address]) uses.add(use);
  }
  return [...uses]
    .sort((a, b) => a.pos - b.pos)
    .map(({ parent, pos }) =>
      ts.isCallExpression(parent)
        ? /^(fetch|sendAs\(.*\))$/s.test(parent.expression.getText()) &&
          parent.arguments[0]?.pos === pos &&
          sendsTheTime(parent)
        : keepsTheTime(parent),
    );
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

it("a request can't hide behind another, or lose the time again", () => {
  const ADDRESS = "`/api/inspections/${id}/moisture`";
  const timed = "{ headers: { ...takenAtHeader(taken) } }";
  const code = (body: string) => readingSaves("a.tsx", `async () => { const url = ${ADDRESS}; ${body} }`);
  expect(code(`await fetch(url, { headers: {} }); await fetch(url, ${timed});`)).toEqual([false, true]);
  expect(code(`await fetch(url, ${timed}); if (again) { const url = ${ADDRESS}; await fetch(url, { headers: {} }); }`)).toEqual([true, false]);
  expect(code("send(url);")).toEqual([false]);
  expect(code("queueWrite({ url, taken });")).toEqual([true]);
  expect(code("queueWrite({ url, payload });")).toEqual([false]);
  for (const hidden of ["window.fetch(url, { body })", "fetch(new URL(url, location.origin), { body })", "save({ url })", "fetch(again ? url : url, { body })"]) {
    const found = code(`await fetch(url, ${timed}); await ${hidden};`);
    expect(found[0], hidden).toBe(true);
    expect(found.slice(1), hidden).toContain(false);
  }
  for (const options of [
    "{ headers: { ...takenAtHeader(taken) }, ...defaults }",
    "{ ...defaults, headers: { ...takenAtHeader(taken) } }",
    "{ headers: { ...takenAtHeader(taken) }, headers: {} }",
    "{ headers: { ...(takenAtHeader(taken) && {}) } }",
    "{ headers: { ...takenAtHeader(taken), ...others } }",
    "{ headers }",
    "options",
  ]) {
    expect(code(`await fetch(url, ${options});`), options).toEqual([false]);
  }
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
