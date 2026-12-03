// Does a test file declare at least one test that is not switched off? Used by the matrix
// checker: a file name and an existing path are not evidence, an empty file has both.
//
// The source is parsed with the TypeScript compiler, so a test written in a comment or a
// string is not seen. A declaration counts when it is it(...) or test(...), optionally with
// only/each/concurrent and the other members in RUNS, and is given a body. Anything under
// describe.skip / .todo / .fixme or xdescribe does not count.
//
// Named limits: this proves a test is written, not that a runner includes the file or that
// the test passes (the results table and CI are that evidence). A condition decided at run
// time (skipIf, test.skip inside a body) counts as active.
import ts from "typescript";

const RUNNERS = new Set(["it", "test"]);
const RUNS = new Set(["only", "concurrent", "sequential", "each", "for", "fails", "skipIf", "runIf", "serial"]);
const SWITCHED_OFF = new Set(["skip", "todo", "fixme"]);

/** The callee as names from the root: it.each(table)("n", fn) gives ["it", "each"]. */
function calleeNames(node) {
  if (ts.isIdentifier(node)) return [node.text];
  if (ts.isPropertyAccessExpression(node)) {
    const base = calleeNames(node.expression);
    return base && [...base, node.name.text];
  }
  if (ts.isCallExpression(node)) return calleeNames(node.expression);
  if (ts.isTaggedTemplateExpression(node)) return calleeNames(node.tag);
  return null;
}

const isSkippedGroup = (names) =>
  names[0] === "xdescribe" || (names.includes("describe") && names.some((n) => SWITCHED_OFF.has(n)));

const isBody = (a) =>
  ts.isArrowFunction(a) || ts.isFunctionExpression(a) || ts.isCallExpression(a) || (ts.isIdentifier(a) && a.text !== "undefined");

const isTest = (names, args) => RUNNERS.has(names[0]) && names.slice(1).every((n) => RUNS.has(n)) && args.slice(1).some(isBody);

export function hasActiveTest(source, fileName) {
  const kind = /\.[jt]sx$/i.test(fileName) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const tree = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, false, kind);
  const search = (node) => {
    const names = ts.isCallExpression(node) ? calleeNames(node.expression) : null;
    if (names && isSkippedGroup(names)) return false;
    if (names && isTest(names, node.arguments)) return true;
    return ts.forEachChild(node, search) === true;
  };
  return search(tree);
}
