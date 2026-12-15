/**
 * RA-8772: no code may write raw HTML into a page, except the places listed
 * here with a reason and an exact count. Build HTML with lib/html/safe-html.ts.
 *
 * The guard looks for the NAME of each raw HTML sink in the syntax tree, not for
 * one way of writing it: `el.innerHTML = x`, `el["innerHTML"] += x`,
 * `{ innerHTML: x }` and `const { innerHTML } = el` all count. Comments and
 * longer strings do not. It cannot see a name put together at run time
 * (`el["inner" + "HTML"]`), and does not read .html files.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const SINKS = new Set([
  "innerHTML",
  "outerHTML",
  "insertAdjacentHTML",
  "setHTMLUnsafe",
  "parseHTMLUnsafe",
  "createContextualFragment",
  "dangerouslySetInnerHTML",
  "srcdoc",
  "srcDoc",
]);

const STATIC = "a constant or a value the code makes, with no typed text";
const EXCEPTIONS: Record<string, { sink: string; count: number; reason: string }> = {
  "lib/html/safe-html.ts": { sink: "innerHTML", count: 1, reason: "the one writer; takes only SafeHtml" },
  "app/billing/success/page.tsx": { sink: "dangerouslySetInnerHTML", count: 1, reason: STATIC },
  "app/layout.tsx": { sink: "dangerouslySetInnerHTML", count: 3, reason: STATIC },
  "app/dashboard/settings/email-templates/page.tsx": { sink: "srcDoc", count: 1, reason: "iframe sandboxed without allow-scripts" },
  "components/InspectionReportViewer.tsx": { sink: "dangerouslySetInnerHTML", count: 1, reason: "print stylesheet" },
  "components/ProfessionalDocumentViewer.tsx": { sink: "dangerouslySetInnerHTML", count: 1, reason: "cleaned by DOMPurify first" },
  "components/RestorationInspectionReportViewer.tsx": { sink: "dangerouslySetInnerHTML", count: 1, reason: "print stylesheet" },
  "components/ScopeOfWorksViewer.tsx": { sink: "dangerouslySetInnerHTML", count: 1, reason: "print stylesheet" },
  "components/VisualCostEstimationViewer.tsx": { sink: "dangerouslySetInnerHTML", count: 1, reason: "print stylesheet" },
  "components/VisualScopeOfWorksViewer.tsx": { sink: "dangerouslySetInnerHTML", count: 1, reason: "print stylesheet" },
  "components/restoration/RestorationInvoiceForm.tsx": { sink: "dangerouslySetInnerHTML", count: 1, reason: "print stylesheet" },
  "components/seo/JsonLd.tsx": { sink: "dangerouslySetInnerHTML", count: 1, reason: "structured data for public pages" },
  "components/seo/VideoObjectSchema.tsx": { sink: "dangerouslySetInnerHTML", count: 1, reason: "structured data for public pages" },
  "components/ui/chart.tsx": { sink: "dangerouslySetInnerHTML", count: 1, reason: "chart colours" },
};

/** Code that does not run in the product. Every other folder is read, new ones too. */
const SKIP_DIRS = new Set([
  "node_modules", "docs", "e2e", "tests", "test-results", "playwright-report",
  "coverage", "android", "ios", "dist", "build", "out",
]);
const isTest = (path: string) =>
  /(^|\/)__(tests|mocks)__\//.test(path) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(path);

const ROOT = process.cwd();
function sourceFiles(dir = ROOT): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory())
      return entry.name.startsWith(".") || SKIP_DIRS.has(entry.name) ? [] : sourceFiles(full);
    const path = relative(ROOT, full).replaceAll("\\", "/");
    return /\.[cm]?[jt]sx?$/.test(path) && !isTest(path) ? [path] : [];
  });
}

function findSinks(path: string, text: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isIdentifier(node) || ts.isPrivateIdentifier(node) || ts.isStringLiteralLike(node)) &&
      SINKS.has(node.text)
    )
      found.push(node.text);
    if (
      ts.isPropertyAccessExpression(node) &&
      /^(write|writeln)$/.test(node.name.text) &&
      /document$/i.test(node.expression.getText())
    )
      found.push(`document.${node.name.text}`);
    ts.forEachChild(node, visit);
  };
  // Every file is read as TSX-capable except plain .ts, where <T>x is a cast.
  const kind = /\.[cm]?ts$/.test(path) ? ts.ScriptKind.TS : ts.ScriptKind.TSX;
  visit(ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind));
  return found;
}

/** A quick text test before the slow parse. It must never hide a real sink. */
const HINT = new RegExp([...SINKS, "document\\s*\\.\\s*write", "\\\\[ux]"].join("|"), "i");
const isWriteHint = (text: string) => /\bwrite(ln)?\b/.test(text) && /document/i.test(text);

const files = sourceFiles();
const actual = new Map<string, string[]>();
for (const path of files) {
  const text = readFileSync(resolve(ROOT, path), "utf8");
  if (!HINT.test(text) && !isWriteHint(text)) continue;
  const found = findSinks(path, text);
  if (found.length) actual.set(path, found);
}

describe("raw HTML writes (RA-8772)", () => {
  it("reads the whole product", () => {
    expect(files.length).toBeGreaterThan(2500);
    const seen = new Set(files.map((f) => f.split("/")[0]));
    for (const top of ["app", "components", "lib", "hooks", "packages", "mobile", "public"])
      expect(seen).toContain(top);
    expect(files).toContain("lib/pdf-export.ts");
    expect(files).toContain("lib/claims-export.ts");
  });

  it("finds them only in the listed places, as many as listed", () => {
    const expected = Object.entries(EXCEPTIONS).map(([path, e]) => [
      path,
      Array<string>(e.count).fill(e.sink),
    ]);
    expect(Object.fromEntries(actual)).toEqual(Object.fromEntries(expected));
  });

  it("gives a reason for every exception", () => {
    for (const { reason } of Object.values(EXCEPTIONS)) expect(reason.length).toBeGreaterThan(10);
  });

  it("keeps the facts two exceptions rest on", () => {
    const read = (path: string) => readFileSync(resolve(ROOT, path), "utf8");
    const preview = read("app/dashboard/settings/email-templates/page.tsx");
    expect(preview).toMatch(/srcDoc=\{[^}]*\}[^>]*sandbox="allow-same-origin"/);
    expect(preview).not.toContain("allow-scripts");
    expect(read("components/ProfessionalDocumentViewer.tsx")).toMatch(
      /sanitizedHtml\s*=[^;]*DOMPurify\.sanitize/,
    );
  });

  it.each([
    ["assignment", "a.ts", "el.innerHTML = x"],
    ["append", "a.ts", "el.innerHTML += x"],
    ["brackets", "a.ts", `el["innerHTML"] = x`],
    ["template brackets", "a.ts", "el[`innerHTML`] = x"],
    ["escaped name", "a.ts", `el["\\x69nnerHTML"] = x`],
    ["escaped identifier", "a.ts", "el.\\u0069nnerHTML = x"],
    ["optional chain", "a.ts", "ref.current!.innerHTML = x"],
    ["object assign", "a.ts", "Object.assign(el, { innerHTML: x })"],
    ["shorthand", "a.ts", "Object.assign(el, { innerHTML })"],
    ["outer", "a.ts", "el.outerHTML = x"],
    ["adjacent", "a.ts", `el.insertAdjacentHTML("beforeend", x)`],
    ["range", "a.ts", "range.createContextualFragment(x)"],
    ["unsafe set", "a.ts", "el.setHTMLUnsafe(x)"],
    ["unsafe parse", "a.ts", "Document.parseHTMLUnsafe(x)"],
    ["document.write", "a.ts", "window.document.write(x)"],
    ["document.writeln", "a.ts", "iframe.contentDocument.writeln(x)"],
    ["React prop", "a.tsx", "const a = <p dangerouslySetInnerHTML={{ __html: x }} />"],
    ["iframe", "a.tsx", "const a = <iframe srcDoc={x} />"],
    ["script file", "a.js", "el.innerHTML = x"],
  ])("sees a planted %s, and the quick test lets it through", (_name, path, code) => {
    expect(HINT.test(code) || isWriteHint(code)).toBe(true);
    expect(findSinks(path, code)).toHaveLength(1);
  });

  it.each([
    ["a comment", "// el.innerHTML = x"],
    ["a longer string", `const help = "never set innerHTML here"`],
    ["text only", "el.textContent = x"],
    ["another write", "stream.write(x)"],
  ])("does not report %s", (_name, code) => {
    expect(findSinks("a.ts", code)).toEqual([]);
  });
});
