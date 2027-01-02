/**
 * RA-9362 - a reading saved live can be held up by weak signal and arrive after
 * a newer one. Every screen of the web app that saves one must send the time Save was pressed.
 *
 * This catches the ordinary slips: a request, retry or queued write with the time
 * left off. It can't follow an address built from variables or joined from pieces, and it doesn't prove
 * when `taken` was read. Each screen's own tests do that.
 * The separate `mobile/` app isn't released and doesn't send the time yet (RA-9363).
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";

/** Every kind of file the web app can be written in. */
const CODE = /\.[cm]?[jt]sx?$/;
const SAVES = /^`\/api\/inspections\/\$\{[^}]+\}\/(?:moisture|environmental)`$/;
/** The end of that address inside any piece of text, whatever it is joined to or followed by. */
const SAVES_PART = /\/(?:moisture|environmental)\/?\s*(?:[?#]|$)/;
/** The same before a `${…}`, where a slash means what follows is one saved reading's id. */
const SAVES_BEFORE_VALUE = /\/(?:moisture|environmental)(?:\/?[?#].*)?$/;

/** A piece of text, other than the name of a file to import. */
const isText = (node: ts.Node): node is ts.LiteralLikeNode =>
  (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) &&
  !ts.isImportDeclaration(node.parent) &&
  !ts.isExportDeclaration(node.parent) &&
  !ts.isExternalModuleReference(node.parent) &&
  !(ts.isCallExpression(node.parent) && node.parent.expression.kind === ts.SyntaxKind.ImportKeyword);

/** A property whose name is worked out as it runs could replace any other. */
const isPlain = (p: ts.ObjectLiteralElementLike) =>
  !ts.isSpreadAssignment(p) && !(p.name && ts.isComputedPropertyName(p.name));

/** True when a property is written once, with a value like this one. */
const onlyValue = (entry: ts.ObjectLiteralExpression, name: string, value: RegExp) => {
  const named = entry.properties.filter((p) => p.name?.getText().replace(/["']/g, "") === name);
  return named.length === 1 && ts.isPropertyAssignment(named[0]) && value.test(named[0].initializer.getText());
};

/** True when the last thing the request's only headers do is add the time. Anything less plain is refused. */
function sendsTheTime(call: ts.CallExpression): boolean {
  const options = call.arguments[1];
  if (!options || !ts.isObjectLiteralExpression(options)) return false;
  if (!options.properties.every(isPlain)) return false;
  const named = options.properties.filter((p) => /^["']?headers["']?$/.test(p.name?.getText() ?? ""));
  if (named.length !== 1 || !ts.isPropertyAssignment(named[0])) return false;
  const headers = named[0].initializer;
  const last = ts.isObjectLiteralExpression(headers) ? headers.properties.at(-1) : undefined;
  return (
    last !== undefined &&
    ts.isSpreadAssignment(last) &&
    ts.isCallExpression(last.expression) &&
    last.expression.expression.getText() === "takenAtHeader" &&
    // The moment kept from when Save was pressed, never one read as the request goes.
    last.expression.arguments.length === 1 &&
    last.expression.arguments[0].getText() === "taken"
  );
}

/** The two kinds of queued write that keep the time with the reading until there is signal. The rest drop it. */
const KEEPS_TIME = /^["'](?:moisture-reading|environmental-data)["']$/;

/** True for `queueWrite({ type: "moisture-reading", endpoint, taken, … })`. */
function keepsTheTime(use: ts.Node): boolean {
  const entry = use.parent;
  return (
    ts.isShorthandPropertyAssignment(use) &&
    ts.isObjectLiteralExpression(entry) &&
    ts.isCallExpression(entry.parent) &&
    entry.parent.expression.getText() === "queueWrite" &&
    entry.properties.every(isPlain) &&
    onlyValue(entry, "type", KEEPS_TIME) &&
    entry.properties.filter((p) => /^["']?taken["']?$/.test(p.name?.getText() ?? "")).length === 1 &&
    entry.properties.some((p) => ts.isShorthandPropertyAssignment(p) && p.name.text === "taken")
  );
}

/**
 * Every use of an address that saves a reading, and whether it is a plain
 * request that sends the time. Any other use could send it too, so it is refused.
 */
function readingSaves(file: string, code: string): boolean[] {
  const kind = /\.[cm]?ts$/.test(file) ? ts.ScriptKind.TS : ts.ScriptKind.TSX;
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, kind);
  // Code that can't be read in full could hide a save.
  const { parseDiagnostics } = source as unknown as { parseDiagnostics: ts.Diagnostic[] };
  if (parseDiagnostics.length > 0) throw new Error(`${file} can't be read`);
  const all: ts.Node[] = [];
  const collect = (node: ts.Node) => {
    all.push(node);
    ts.forEachChild(node, collect);
  };
  collect(source);
  const uses = new Set<ts.Node>();
  // Only the plain address below can be followed to its request. Any other way of writing it is refused.
  const otherwise = all.filter((node) => {
    const part = ts.isTemplateHead(node) || ts.isTemplateMiddle(node) ? SAVES_BEFORE_VALUE : SAVES_PART;
    if (!isText(node) || !part.test(node.text)) return false;
    const whole = ts.isTemplateTail(node) ? node.parent.parent : node;
    return !SAVES.test(whole.getText());
  });
  for (const address of all.filter((node) => ts.isTemplateExpression(node) && SAVES.test(node.getText()))) {
    const named = address.parent;
    // Only a `const` keeps one address, in one block, and only one that isn't exported keeps it in this file.
    if (!ts.isVariableDeclaration(named) || !(named.parent.flags & ts.NodeFlags.Const) || /^export\b/.test(named.parent.parent.getText())) {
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
  return [...uses, ...otherwise]
    .sort((a, b) => a.pos - b.pos)
    .map((use) => !otherwise.includes(use) && timed(use));
}

function timed({ parent, pos }: ts.Node): boolean {
  return ts.isCallExpression(parent)
    ? /^(fetch|sendAs\(.*\))$/s.test(parent.expression.getText()) &&
        parent.arguments[0]?.pos === pos &&
        sendsTheTime(parent)
    : keepsTheTime(parent);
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
  expect(code("queueWrite({ type: \"moisture-reading\", url, taken });")).toEqual([true]);
  expect(code("queueWrite({ type: \"moisture-reading\", url, payload });")).toEqual([false]);
  for (const type of ["", "type,", "type: kind,", "type: 'scope-item',", "type: 'inspection-update',", "type: 'moisture-reading', type: 'scope-item',"]) {
    expect(code(`queueWrite({ ${type} url, taken });`), type).toEqual([false]);
  }
  expect(code("queueWrite({ type: \"moisture-reading\", url, taken, [key]: late });")).toEqual([false]);
  expect(code("queueWrite({ type: \"moisture-reading\", url, taken, taken: captureMoment() });")).toEqual([false]);
  expect(code("queueWrite({ type: \"moisture-reading\", url, taken, 'taken': captureMoment() });")).toEqual([false]);
  expect(code("queueWrite({ type: \"moisture-reading\", url, taken: captureMoment() });")).toEqual([false]);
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
    "{ headers: { ...takenAtHeader(taken) }, [key]: {} }",
    "{ headers: { ...takenAtHeader(captureMoment()) } }",
    "{ headers: { ...takenAtHeader(again ? captureMoment() : taken) } }",
    "{ headers }",
    "options",
  ]) {
    expect(code(`await fetch(url, ${options});`), options).toEqual([false]);
  }
});

it("refuses the save address written any other way", () => {
  const timed = "{ headers: { ...takenAtHeader(taken) } }";
  for (const address of [
    "`/api/inspections/${id}/moisture?retry=1`",
    "`/api/inspections/${id}/environmental/`",
    "`/api/inspections/${id}/moisture#${n}`",
    '"/api/inspections/" + id + "/moisture"',
    "'/api/inspections/'.concat(id, '/environmental?again')",
    "`${base}/moisture`",
    "`/api/inspections/${id}/moisture `",
    '"/api/inspections/1/environmental\\n"',
    "`/api/inspections/${id}/moisture${query}`",
    "`/api/inspections/${id}/moisture/?retry=${n}`",
  ]) {
    expect(readingSaves("a.tsx", `fetch(${address}, ${timed});`), address).toEqual([false]);
  }
  // Names of files, and addresses that save something else, are not saves.
  expect(readingSaves("a.tsx", 'import { a } from "@/lib/moisture"; import("@/lib/moisture"); fetch(`/api/inspections/${id}/moisture-map`); fetch(`/api/inspections/${id}/moisture/${readingId}`);')).toEqual([]);
});

it("follows only an address that can't change or outlive its block", () => {
  const first = "await fetch(url, { headers: { ...takenAtHeader(taken) } });";
  const save = (kind: string) =>
    readingSaves("a.ts", `async () => { try { ${kind} url = \`/api/inspections/\${id}/moisture\`; ${first} } catch { await fetch(url, {}); } }`);
  expect(save("const")).toEqual([true]);
  for (const kind of ["var", "let"]) expect(save(kind), kind).toEqual([false]);
  expect(readingSaves("a.ts", "export const url = `/api/inspections/${id}/moisture`; const save = async () => { " + first + " };")).toEqual([false]);
});

it("reads .ts and .tsx files each as their own language, and refuses one it can't read", () => {
  const save = "fetch(`/api/inspections/${id}/moisture`, { method: \"POST\", body });";
  const generic = "const copy = <T>(x: T) => x; const n = <number>m;";
  expect(readingSaves("hooks/a.ts", `${generic} ${save}`)).toEqual([false]);
  expect(readingSaves("hooks/a.ts", `${generic} const again = () => ${save}`)).toEqual([false]);
  expect(readingSaves("a.tsx", `const el = <p>Saved</p>; ${save}`)).toEqual([false]);
  for (const file of ["lib/a.js", "lib/a.jsx", "lib/a.mjs", "lib/a.cts"]) {
    expect(CODE.test(file), file).toBe(true);
    expect(readingSaves(file, save), file).toEqual([false]);
  }
  expect(() => readingSaves("a.tsx", `${generic} ${save}`)).toThrow("can't be read");
});

/** The queue writes its own entries. offline-existing-job.test.ts checks that they keep the time. */
const QUEUE = "lib/nir-sync-queue.ts";

it("every web app screen that saves a reading sends when it was taken", () => {
  const files = execFileSync("git", ["ls-files", "-z", "--", "app", "components", "hooks", "lib"], {
    encoding: "utf8",
  })
    .split("\0")
    .filter((file) => CODE.test(file) && !file.includes("__tests__") && !file.startsWith("app/api/") && file !== QUEUE);
  const savers = files
    .map((file) => ({ file, saves: readingSaves(file, readFileSync(file, "utf8")) }))
    .filter(({ saves }) => saves.length > 0);
  expect(savers.length).toBeGreaterThanOrEqual(4);
  expect(savers.filter(({ saves }) => saves.includes(false))).toEqual([]);
});
