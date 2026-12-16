// Shared comment stripper for the static route analysers.
//
// One owner: the route tenancy inventory and the AI route budget coverage
// analyser both import this function; neither keeps its own copy.
import ts from "typescript";

/** Comments removed, so a call named in prose is not a call. */
export function stripComments(source: string): string {
  const file = ts.createSourceFile(
    "x.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const ranges = new Map<number, number>();
  const visit = (node: ts.Node): void => {
    if (
      node.kind >= ts.SyntaxKind.FirstJSDocNode &&
      node.kind <= ts.SyntaxKind.LastJSDocNode
    ) {
      return;
    }
    const children = node.getChildren(file);
    if (children.length === 0) {
      for (const range of ts.getLeadingCommentRanges(source, node.pos) ?? []) {
        ranges.set(range.pos, range.end);
      }
      return;
    }
    children.forEach(visit);
  };
  visit(file);
  let out = "";
  let at = 0;
  for (const [pos, end] of [...ranges].sort((a, b) => a[0] - b[0])) {
    if (pos < at) continue;
    out += `${source.slice(at, pos)} `;
    at = end;
  }
  return out + source.slice(at);
}
