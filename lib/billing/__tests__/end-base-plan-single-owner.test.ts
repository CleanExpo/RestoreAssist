/**
 * RA-8708 — one owner ends a base plan.
 *
 * Three callers each called downgradeUserToCanceled and each had to remember
 * the steps around it (tell the holder, end the Stripe subscription on a
 * refund). Only one remembered to tell. Now endBasePlan in the Stripe webhook
 * route does every step, and it is the only caller of downgradeUserToCanceled.
 *
 * This reads every source file under app/, lib/ and components/ with the
 * TypeScript parser and fails when a call to downgradeUserToCanceled sits
 * anywhere but inside endBasePlan. A comment, an import or a string naming the
 * function is not a call.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";

const REPO = join(__dirname, "..", "..", "..");
const TARGET = "downgradeUserToCanceled";
const OWNER = { file: "app/api/webhooks/stripe/route.ts", fn: "endBasePlan" };

function walk(dir: string, out: string[]): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "__tests__" || name.startsWith("."))
      continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.tsx?$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name))
      out.push(full);
  }
  return out;
}

/**
 * The named function declaration a call is written in. Arrow functions and
 * callbacks inside it count as the declaration (the owner's transaction body
 * is one); a call outside any declaration is "(top level)".
 */
function enclosingFunction(node: ts.Node): string | null {
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isFunctionDeclaration(p) && p.name) return p.name.text;
  }
  return null;
}

/** "file > enclosing function" for every call to the target in one source. */
export function callSites(file: string, text: string): string[] {
  const source = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const found: string[] = [];
  const visit = (n: ts.Node) => {
    if (
      ts.isCallExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === TARGET
    ) {
      found.push(`${file} > ${enclosingFunction(n) ?? "(top level)"}`);
    }
    ts.forEachChild(n, visit);
  };
  visit(source);
  return found;
}

describe("RA-8708: only endBasePlan calls downgradeUserToCanceled", () => {
  it("finds a planted direct call (the check can fail)", () => {
    const planted = `
      // ${TARGET}(a, b) in a comment is not a call
      import { ${TARGET} } from "@/app/api/webhooks/stripe/route";
      export async function reconcile() { await ${TARGET}("u", { id: "s" }); }
    `;
    expect(callSites("lib/cron/planted.ts", planted)).toEqual([
      "lib/cron/planted.ts > reconcile",
    ]);
  });

  it("every call in the source tree is inside the owner", () => {
    const files = ["app", "lib", "components"].flatMap((d) =>
      walk(join(REPO, d), []),
    );
    const sites = files.flatMap((full) => {
      const rel = relative(REPO, full).split(sep).join("/");
      const text = readFileSync(full, "utf8");
      return text.includes(TARGET) ? callSites(rel, text) : [];
    });
    // The owner calls it; nothing else does.
    expect(sites.length).toBeGreaterThan(0);
    expect(sites).toEqual(sites.map(() => `${OWNER.file} > ${OWNER.fn}`));
  });
});
