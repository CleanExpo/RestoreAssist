/**
 * RA-8772: build a value for a TypeScript type by reading the type itself, so a
 * field added to the type is tested without editing a list. A type this cannot
 * read is an error, never a silent skip.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";

export type LeafKind = "string" | "number" | "boolean" | "key";
export type Leaf = (path: string, kind: LeafKind) => unknown;

export interface TypeFiller {
  fill(typeName: string, leaf: Leaf): unknown;
  /**
   * Every leaf of the type, except the kinds named in `leaveOut`. It fills the
   * type with a different marker in each leaf and reads the markers back, so a
   * field that did not get its own value is an error, whatever the reason.
   */
  paths(typeName: string, leaveOut?: LeafKind[]): string[];
}

export function typeFiller(file: string): TypeFiller {
  const source = ts.createSourceFile(
    file,
    readFileSync(resolve(process.cwd(), file), "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const named = new Map<string, ts.InterfaceDeclaration | ts.TypeAliasDeclaration>();
  source.forEachChild((node) => {
    if (!ts.isInterfaceDeclaration(node) && !ts.isTypeAliasDeclaration(node)) return;
    // TypeScript merges two declarations of one interface; this reader does not.
    if (named.has(node.name.text))
      throw new Error(`${file}: ${node.name.text} is declared more than once`);
    named.set(node.name.text, node);
  });

  /** The key the running program sees: no quotes. Anything else is refused. */
  const keyOf = (name: ts.PropertyName): string => {
    if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name))
      return name.text;
    throw new Error(`${file}: cannot read the member name ${name.getText()}`);
  };

  const members = (list: ts.NodeArray<ts.TypeElement>, path: string, leaf: Leaf) => {
    const out: Record<string, unknown> = {};
    for (const m of list) {
      if (!ts.isPropertySignature(m) || !m.type)
        throw new Error(`${file}: cannot read member ${m.getText()} of ${path || "the type"}`);
      const name = keyOf(m.name);
      out[name] = fillNode(m.type, path ? `${path}.${name}` : name, leaf);
    }
    return out;
  };

  const fillNamed = (name: string, path: string, leaf: Leaf): unknown => {
    const decl = named.get(name);
    if (!decl) throw new Error(`${file}: type ${name} is not declared in this file (${path})`);
    if (ts.isTypeAliasDeclaration(decl)) return fillNode(decl.type, path, leaf);
    if (decl.heritageClauses) throw new Error(`${file}: ${name} extends another type`);
    return members(decl.members, path, leaf);
  };

  const isNothing = (n: ts.TypeNode) =>
    n.kind === ts.SyntaxKind.UndefinedKeyword ||
    (ts.isLiteralTypeNode(n) && n.literal.kind === ts.SyntaxKind.NullKeyword);

  const fillNode = (node: ts.TypeNode, path: string, leaf: Leaf): unknown => {
    switch (node.kind) {
      case ts.SyntaxKind.StringKeyword:
        return leaf(path, "string");
      case ts.SyntaxKind.NumberKeyword:
        return leaf(path, "number");
      case ts.SyntaxKind.BooleanKeyword:
        return leaf(path, "boolean");
    }
    if (ts.isParenthesizedTypeNode(node)) return fillNode(node.type, path, leaf);
    if (ts.isTypeLiteralNode(node)) return members(node.members, path, leaf);
    if (ts.isArrayTypeNode(node)) return [fillNode(node.elementType, `${path}[]`, leaf)];
    if (ts.isUnionTypeNode(node)) {
      const real = node.types.filter((t) => !isNothing(t));
      if (real.length === 1) return fillNode(real[0], path, leaf);
    }
    if (ts.isTypeReferenceNode(node)) {
      const name = node.typeName.getText();
      const args = node.typeArguments ?? [];
      if (name === "Array" && args.length === 1)
        return [fillNode(args[0], `${path}[]`, leaf)];
      if (name === "Record" && args[0]?.kind === ts.SyntaxKind.StringKeyword)
        return {
          [String(leaf(`${path}{key}`, "key"))]: fillNode(args[1], `${path}{value}`, leaf),
        };
      if (args.length === 0) return fillNamed(name, path, leaf);
    }
    throw new Error(`${file}: cannot fill ${path}: ${node.getText()}`);
  };

  return {
    fill: (typeName, leaf) => fillNamed(typeName, "", leaf),
    paths(typeName, leaveOut = []) {
      const leaves: { path: string; kind: LeafKind }[] = [];
      const filled = fillNamed(typeName, "", (path, kind) => {
        leaves.push({ path, kind });
        return `<leaf ${leaves.length - 1}>`;
      });
      const kept = JSON.stringify(filled);
      const seen = new Set<string>();
      leaves.forEach(({ path }, i) => {
        if (!kept.includes(`<leaf ${i}>`))
          throw new Error(`${file}: ${typeName} loses the value of ${path}`);
        if (seen.has(path))
          throw new Error(`${file}: ${typeName} has two fields at ${path}`);
        seen.add(path);
      });
      return leaves.filter((l) => !leaveOut.includes(l.kind)).map((l) => l.path);
    },
  };
}
