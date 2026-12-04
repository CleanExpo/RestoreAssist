/**
 * RA-8683 — follows a database row to each reply of a route handler.
 *
 * The static guard beside this file asks "does this handler call the money
 * owner?". One call anywhere satisfied it, so GET /api/inspections redacted its
 * reportId reply and sent every other reply whole. This asks the question per
 * reply: can a row read with all its columns reach a `return` or a response
 * body without passing through lib/auth/redact-money?
 *
 * It reads one route file's syntax tree; nothing is imported or run.
 *
 * NAMED LIMITS. This rule does not see the following; only a behaviour test
 * for the route would:
 *  - a row a lib/ helper reads (the guidewire export and the dispute pack read
 *    their cost lines that way);
 *  - anything in a handler that calls assertMoneyViewer anywhere, so a gate on
 *    one branch only is not checked;
 *  - rows pushed into an existing array or assigned onto an existing object;
 *  - text built from a row (template, concatenation, join), and a stream or
 *    buffer filled inside a callback;
 *  - server pages: only route.ts files are read.
 */
import ts from "typescript";

export interface RowRules {
  /** Prisma models whose whole rows must go through the owner. */
  models: ReadonlySet<string>;
  /** Relation names that, included whole, carry such rows. */
  relations: ReadonlySet<string>;
  /** Column names that are money wherever a read selects them. */
  columns: ReadonlySet<string>;
}

const READS = new Set([
  "findMany",
  "findFirst",
  "findUnique",
  "findFirstOrThrow",
  "findUniqueOrThrow",
  "create",
  "createManyAndReturn",
  "update",
  "updateManyAndReturn",
  "upsert",
  "delete",
]);
const OWNER = new Set(["moneySafe", "redactMoney"]);
const VERB = /^(GET|POST|PUT|PATCH|DELETE)$/;

type Fn = ts.FunctionLikeDeclaration;

const unwrap = (n: ts.Expression): ts.Expression =>
  ts.isAwaitExpression(n) ||
  ts.isParenthesizedExpression(n) ||
  ts.isAsExpression(n) ||
  ts.isNonNullExpression(n) ||
  ts.isSatisfiesExpression(n)
    ? unwrap(n.expression)
    : n;

function propertyOf(node: ts.Node | undefined, name: string) {
  if (!node || !ts.isObjectLiteralExpression(node)) return undefined;
  return node.properties.find(
    (p): p is ts.PropertyAssignment =>
      ts.isPropertyAssignment(p) && p.name.getText() === name,
  );
}

/** Whether an include/select tree pulls a whole money row or a money column. */
function treeCarries(node: ts.Expression, rules: RowRules): boolean {
  if (!ts.isObjectLiteralExpression(node)) return false;
  return node.properties.some((p) => {
    if (!ts.isPropertyAssignment(p)) return false;
    const name = p.name.getText();
    if (name === "_count") return false;
    const value = p.initializer;
    const taken = value.kind === ts.SyntaxKind.TrueKeyword;
    if (taken) return rules.relations.has(name) || rules.columns.has(name);
    if (rules.relations.has(name) && ts.isObjectLiteralExpression(value)) {
      if (!propertyOf(value, "select")) return true;
    }
    return treeCarries(value, rules);
  });
}

/** `prisma.<model>.<read>(…)` that returns money-bearing rows. */
function isRowRead(call: ts.CallExpression, rules: RowRules): boolean {
  const read = call.expression;
  if (!ts.isPropertyAccessExpression(read) || !READS.has(read.name.text))
    return false;
  const model = read.expression;
  if (!ts.isPropertyAccessExpression(model)) return false;
  if (!/^(prisma|tx|db)$/.test(model.expression.getText())) return false;
  const args = call.arguments[0];
  const select = propertyOf(args, "select");
  if (rules.models.has(model.name.text) && !select) return true;
  return [select, propertyOf(args, "include")].some(
    (p) => p !== undefined && treeCarries(p.initializer, rules),
  );
}

function parse(file: string, src: string) {
  const source = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
  const host: ts.CompilerHost = {
    getSourceFile: (name) => (name === file ? source : undefined),
    getDefaultLibFileName: () => "lib.d.ts",
    writeFile: () => {},
    getCurrentDirectory: () => "",
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: (name) => name === file,
    readFile: (name) => (name === file ? src : undefined),
  };
  const checker = ts
    .createProgram([file], { noResolve: true, noLib: true }, host)
    .getTypeChecker();
  return { source, checker };
}

/**
 * The replies of `rel` that a money-bearing row can reach, as
 * "<rel>#<VERB>:<line>". Empty means every such row goes through the owner.
 */
export function unredactedReplies(
  rel: string,
  src: string,
  rules: RowRules,
): string[] {
  const { source, checker } = parse(`/${rel}`, src);
  const declarationOf = (id: ts.Identifier): ts.Node | undefined => {
    const symbol =
      ts.isShorthandPropertyAssignment(id.parent) && id.parent.name === id
        ? checker.getShorthandAssignmentValueSymbol(id.parent)
        : checker.getSymbolAtLocation(id);
    return symbol?.valueDeclaration;
  };

  const handlers: [string, ts.Node][] = [];
  const locals = new Map<ts.Node, Fn>();
  for (const statement of source.statements) {
    const exported =
      ts.canHaveModifiers(statement) &&
      ts
        .getModifiers(statement)
        ?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (ts.isFunctionDeclaration(statement)) {
      const name = statement.name?.text ?? "";
      if (exported && VERB.test(name)) handlers.push([name, statement]);
      else locals.set(statement, statement);
    }
    if (ts.isVariableStatement(statement)) {
      for (const d of statement.declarationList.declarations) {
        if (exported && VERB.test(d.name.getText()))
          handlers.push([d.name.getText(), d]);
      }
    }
  }
  const functionDeclared = (node: ts.Node | undefined): Fn | undefined => {
    if (!node) return undefined;
    if (locals.has(node)) return locals.get(node);
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const init = node.initializer;
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init))
        return init;
    }
    return undefined;
  };

  const found = new Set<string>();

  for (const [verb, handler] of handlers) {
    // The handler and the functions of this file it reaches.
    const scope: ts.Node[] = [handler];
    for (let i = 0; i < scope.length; i++) {
      const visit = (n: ts.Node) => {
        if (ts.isIdentifier(n)) {
          const fn = functionDeclared(declarationOf(n));
          const inside =
            fn && scope.some((s) => s.pos <= fn.pos && fn.end <= s.end);
          if (fn && !inside) scope.push(fn);
        }
        ts.forEachChild(n, visit);
      };
      visit(scope[i]);
    }
    const text = scope.map((n) => n.getText()).join("\n");
    if (/\bassertMoneyViewer\s*\(/.test(text)) continue;

    const rows = new Set<ts.Node>(); // declarations holding an unredacted row
    const checks = new Set<ts.Node>(); // declarations holding canSeeMoney()
    const trusted = new Map<string, boolean>(); // "<fn pos>:<arg>" -> redacts it

    /** True only for a caller who may see money. `a && may` counts, `a || may` does not. */
    const isCheck = (n: ts.Expression): boolean => {
      const e = unwrap(n);
      if (ts.isCallExpression(e))
        return e.expression.getText() === "canSeeMoney";
      if (ts.isBinaryExpression(e)) {
        return (
          e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
          (isCheck(e.left) || isCheck(e.right))
        );
      }
      if (!ts.isIdentifier(e)) return false;
      const d = declarationOf(e);
      return d !== undefined && checks.has(d);
    };
    /** +1 when `n` true means "may see money", -1 when it means may not. */
    const polarity = (n: ts.Expression): number => {
      const e = unwrap(n);
      if (
        ts.isPrefixUnaryExpression(e) &&
        e.operator === ts.SyntaxKind.ExclamationToken
      ) {
        return -polarity(e.operand);
      }
      return isCheck(e) ? 1 : 0;
    };

    const returnsOf = (fn: ts.Node): ts.Expression[] => {
      if (ts.isArrowFunction(fn) && !ts.isBlock(fn.body)) return [fn.body];
      const out: ts.Expression[] = [];
      const visit = (n: ts.Node) => {
        if (ts.isReturnStatement(n) && n.expression && !forViewerOnly(n))
          out.push(n.expression);
        if (!ts.isFunctionLike(n)) ts.forEachChild(n, visit);
      };
      ts.forEachChild(fn, visit);
      return out;
    };

    /** Inside the branch of an `if` that only a money viewer enters. */
    const forViewerOnly = (node: ts.Node): boolean => {
      for (let child = node; child.parent; child = child.parent) {
        const parent = child.parent;
        if (!ts.isIfStatement(parent)) continue;
        const sign = polarity(parent.expression);
        if (sign === 1 && child === parent.thenStatement) return true;
        if (sign === -1 && child === parent.elseStatement) return true;
      }
      return false;
    };

    /** Does passing a row as argument `index` of `fn` come back redacted? */
    const redactsArgument = (fn: Fn, index: number): boolean => {
      const key = `${fn.pos}:${index}`;
      const known = trusted.get(key);
      if (known !== undefined) return known;
      const parameter = fn.parameters[index];
      if (!parameter) return false;
      trusted.set(key, false); // recursion stays untrusted
      const before = new Set(rows);
      bind(parameter.name);
      spread(fn);
      const clean = !returnsOf(fn).some(carries);
      rows.clear();
      for (const d of before) rows.add(d);
      trusted.set(key, clean);
      return clean;
    };

    /** Does this local function hand back a row it read or closed over? */
    const entered = new Set<Fn>();
    const returnsRow = (fn: Fn): boolean => {
      if (entered.has(fn)) return false; // a function that calls itself
      entered.add(fn);
      const result = returnsOf(fn).some(carries);
      entered.delete(fn);
      return result;
    };

    const callCarries = (call: ts.CallExpression): boolean => {
      if (isRowRead(call, rules)) return true;
      const callee = call.expression;
      if (ts.isIdentifier(callee)) {
        if (OWNER.has(callee.text)) return false;
        const fn = functionDeclared(declarationOf(callee));
        if (fn) {
          return (
            returnsRow(fn) ||
            call.arguments.some((a, i) => carries(a) && !redactsArgument(fn, i))
          );
        }
      }
      if (ts.isPropertyAccessExpression(callee)) {
        const method = callee.name.text;
        if (/^(count|aggregate|updateMany|deleteMany|createMany)$/.test(method))
          return false;
        if (/^(some|every|includes|join|indexOf|findIndex|test)$/.test(method))
          return false;
        if (carries(callee.expression)) {
          if (method === "map" || method === "flatMap") {
            return call.arguments.some(carries);
          }
          return true;
        }
      }
      // Any other call is assumed to hand back what it was given.
      return call.arguments.some(carries);
    };

    function carries(n: ts.Expression): boolean {
      if (ts.isCallExpression(n)) return callCarries(n);
      if (ts.isNewExpression(n)) return n.arguments?.some(carries) ?? false;
      if (ts.isIdentifier(n)) {
        const d = declarationOf(n);
        return d !== undefined && rows.has(d);
      }
      if (ts.isPropertyAccessExpression(n)) {
        const name = n.name.text;
        return (
          (rules.relations.has(name) || rules.columns.has(name)) &&
          carries(n.expression)
        );
      }
      if (ts.isElementAccessExpression(n)) return carries(n.expression);
      if (ts.isConditionalExpression(n)) {
        const sign = polarity(n.condition);
        if (sign === 1) return carries(n.whenFalse);
        if (sign === -1) return carries(n.whenTrue);
        return carries(n.whenTrue) || carries(n.whenFalse);
      }
      if (ts.isBinaryExpression(n)) {
        const op = n.operatorToken.kind;
        if (op === ts.SyntaxKind.AmpersandAmpersandToken)
          return carries(n.right);
        if (
          op === ts.SyntaxKind.BarBarToken ||
          op === ts.SyntaxKind.QuestionQuestionToken
        ) {
          return carries(n.left) || carries(n.right);
        }
        return false;
      }
      if (ts.isObjectLiteralExpression(n)) {
        return n.properties.some((p) => {
          if (ts.isShorthandPropertyAssignment(p)) return carries(p.name);
          if (ts.isPropertyAssignment(p)) return carries(p.initializer);
          return ts.isSpreadAssignment(p) && carries(p.expression);
        });
      }
      if (ts.isArrayLiteralExpression(n)) return n.elements.some(carries);
      if (ts.isArrowFunction(n) || ts.isFunctionExpression(n))
        return returnsOf(n).some(carries);
      if (
        ts.isSpreadElement(n) ||
        ts.isAwaitExpression(n) ||
        ts.isParenthesizedExpression(n) ||
        ts.isAsExpression(n) ||
        ts.isNonNullExpression(n) ||
        ts.isSatisfiesExpression(n)
      ) {
        return carries(n.expression);
      }
      return false;
    }

    function bind(name: ts.BindingName): boolean {
      if (ts.isIdentifier(name)) {
        const d = declarationOf(name);
        if (!d || rows.has(d)) return false;
        rows.add(d);
        return true;
      }
      let changed = false;
      for (const element of name.elements) {
        if (ts.isBindingElement(element))
          changed = bind(element.name) || changed;
      }
      return changed;
    }

    /** `const [a, b] = await Promise.all([x, y])`: pair names with values. */
    function pairs(
      d: ts.VariableDeclaration,
    ): [ts.BindingName, ts.Expression][] {
      const init = d.initializer!;
      const call = unwrap(init);
      if (
        ts.isArrayBindingPattern(d.name) &&
        ts.isCallExpression(call) &&
        /^(Promise\.all|prisma\.\$transaction)$/.test(call.expression.getText())
      ) {
        const list = call.arguments[0];
        if (list && ts.isArrayLiteralExpression(list)) {
          return d.name.elements.flatMap((element, i) =>
            ts.isBindingElement(element) && list.elements[i]
              ? [
                  [element.name, list.elements[i]] as [
                    ts.BindingName,
                    ts.Expression,
                  ],
                ]
              : [],
          );
        }
      }
      return [[d.name, init]];
    }

    /** Follows rows through declarations and assignments until nothing changes. */
    function spread(root: ts.Node) {
      let changed = true;
      const visit = (n: ts.Node) => {
        if (
          ts.isVariableDeclaration(n) &&
          n.initializer &&
          !functionDeclared(n)
        ) {
          for (const [name, value] of pairs(n)) {
            if (ts.isIdentifier(name) && isCheck(value)) {
              const d = declarationOf(name);
              if (d) checks.add(d);
            }
            if (carries(value)) changed = bind(name) || changed;
          }
        }
        if (
          ts.isBinaryExpression(n) &&
          n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ts.isIdentifier(n.left) &&
          carries(n.right)
        ) {
          changed = bind(n.left) || changed;
        }
        if (
          ts.isForOfStatement(n) &&
          ts.isVariableDeclarationList(n.initializer) &&
          carries(n.expression)
        ) {
          for (const d of n.initializer.declarations)
            changed = bind(d.name) || changed;
        }
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          /^(map|flatMap|forEach|filter|find)$/.test(n.expression.name.text) &&
          carries(n.expression.expression)
        ) {
          const fn = n.arguments[0];
          if (
            fn &&
            (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) &&
            fn.parameters[0]
          ) {
            changed = bind(fn.parameters[0].name) || changed;
          }
        }
        ts.forEachChild(n, visit);
      };
      while (changed) {
        changed = false;
        visit(root);
      }
    }

    for (const node of scope) spread(node);

    const report = (at: ts.Node) => {
      const { line } = source.getLineAndCharacterOfPosition(at.getStart());
      found.add(`${rel}#${verb}:${line + 1}`);
    };
    for (const node of scope) {
      const visit = (n: ts.Node) => {
        // Every response body, wherever it is built.
        const builds =
          (ts.isCallExpression(n) &&
            /^(NextResponse|Response)\.json$/.test(n.expression.getText())) ||
          (ts.isNewExpression(n) &&
            /^(NextResponse|Response)$/.test(n.expression.getText()));
        if (builds) {
          const body = (n as ts.CallExpression).arguments?.[0];
          if (body && !forViewerOnly(n) && carries(body)) report(n);
        }
        ts.forEachChild(n, visit);
      };
      visit(node);
    }
    // And whatever the handler itself returns, so a reply built by a helper
    // is not missed.
    const own = ts.isVariableDeclaration(handler)
      ? handler.initializer
      : handler;
    if (own && ts.isFunctionLike(own)) {
      for (const value of returnsOf(own)) if (carries(value)) report(value);
    }
  }
  return [...found].sort();
}
