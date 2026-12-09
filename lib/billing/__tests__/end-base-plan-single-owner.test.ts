/**
 * RA-8708 — one owner ends a base plan.
 *
 * Three callers each called downgradeUserToCanceled and each had to remember
 * the steps around it (tell the holder, end the Stripe subscription on a
 * refund). Only one remembered to tell. Now endBasePlan in the Stripe webhook
 * route does every step, and it is the only caller of downgradeUserToCanceled.
 *
 * This reads every source file under app/, lib/ and components/ with the
 * TypeScript parser and fails when anything but endBasePlan names
 * downgradeUserToCanceled: a call elsewhere, an import (aliased or not), a
 * namespace member, a lookup by name or a re-export. A comment is not a name.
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

/**
 * Every place one source names the target, as "file > where". A name is an
 * identifier or a string literal equal to it, so an aliased import, a
 * namespace member, a lookup by name and a re-export are all found (Codex
 * review, RA-8708 round 1: the first version saw only direct calls).
 * - the declaration itself reads "file > (declaration)";
 * - a direct call reads "file > <enclosing function>";
 * - any other mention reads "file > <enclosing function> (not a call)".
 */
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
    const named =
      (ts.isIdentifier(n) && n.text === TARGET) ||
      (ts.isStringLiteralLike(n) && n.text === TARGET);
    if (named) {
      const where = enclosingFunction(n) ?? "(top level)";
      const parent = n.parent;
      if (ts.isFunctionDeclaration(parent) && parent.name === n) {
        found.push(`${file} > (declaration)`);
      } else if (ts.isCallExpression(parent) && parent.expression === n) {
        found.push(`${file} > ${where}`);
      } else {
        found.push(`${file} > ${where} (not a call)`);
      }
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
    expect(callSites("lib/cron/planted.ts", planted)).toContain(
      "lib/cron/planted.ts > reconcile",
    );
  });

  it.each([
    [
      "an aliased import",
      `import { ${TARGET} as endIt } from "@/app/api/webhooks/stripe/route";
       export async function run() { await endIt("u", { id: "s" }); }`,
    ],
    [
      "a namespace import",
      `import * as webhook from "@/app/api/webhooks/stripe/route";
       export async function run() { await webhook.${TARGET}("u", { id: "s" }); }`,
    ],
    [
      "a lookup by name",
      `import * as webhook from "@/app/api/webhooks/stripe/route";
       export async function run() { await webhook["${TARGET}"]("u", { id: "s" }); }`,
    ],
    [
      "a re-export",
      `export { ${TARGET} as end } from "@/app/api/webhooks/stripe/route";`,
    ],
  ])("finds %s (the check can fail)", (_name, planted) => {
    expect(callSites("lib/cron/planted.ts", planted).length).toBeGreaterThan(0);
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
    // It is declared once and called by the owner; nothing else names it.
    expect(sites).toContain(`${OWNER.file} > ${OWNER.fn}`);
    const allowed = new Set([
      `${OWNER.file} > (declaration)`,
      `${OWNER.file} > ${OWNER.fn}`,
    ]);
    expect(sites.filter((s) => !allowed.has(s))).toEqual([]);
    // It reads every source file (~2 s alone). Under a full parallel suite on
    // a loaded machine it measured past the 20 s default, so it gets its own
    // limit; the assertions are unchanged.
  }, 60_000);
});
