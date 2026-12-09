// @vitest-environment node
/**
 * RA-8775: one text-to-PDF renderer. Four routes each had their own
 * `addDocumentToPDF`; three of the four copies lost text or failed on a
 * character outside the font. This guard fails when a route under
 * app/api/reports grows its own copy again.
 *
 * It finds the routes by walking the folder (no hand-typed list), and it
 * carries its own positive controls so it cannot pass by seeing nothing.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "../../..");
const REPORTS_API = path.join(ROOT, "app", "api", "reports");

/** The names a private copy of the text renderer has used. */
const OWN_RENDERER =
  /\b(?:function|const|let|var)\s+_?(?:addDocumentToPDF|addVersionHistoryToPDF|generatePDFDocument)\b/i;

function declaresOwnTextRenderer(source: string): boolean {
  return OWN_RENDERER.test(source);
}

function routeFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "node_modules") continue;
      out.push(...routeFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const rel = (file: string) => path.relative(ROOT, file).split(path.sep).join("/");

/** The routes that print a stored text document. They must use the one renderer. */
const TEXT_DOCUMENT_ROUTES = [
  "app/api/reports/[id]/export-package/route.ts",
  "app/api/reports/[id]/download-scope/route.ts",
  "app/api/reports/[id]/download-cost-estimation/route.ts",
  "app/api/reports/[id]/download-inspection-report/route.ts",
];

describe("RA-8775 one text-to-PDF renderer", () => {
  const files = routeFiles(REPORTS_API);

  it("control: the walk sees the report routes", () => {
    expect(files.length).toBeGreaterThanOrEqual(40);
    const seen = new Set(files.map(rel));
    for (const route of TEXT_DOCUMENT_ROUTES) expect(seen.has(route), route).toBe(true);
  });

  it("control: the pattern catches each shape of a private copy", () => {
    expect(declaresOwnTextRenderer("async function addDocumentToPDF(\n  pdfDoc,")).toBe(true);
    expect(declaresOwnTextRenderer("const addDocumentToPDF = async (")).toBe(true);
    expect(declaresOwnTextRenderer("async function _generatePDFDocument(")).toBe(true);
    expect(declaresOwnTextRenderer("async function addVersionHistoryToPDF(")).toBe(true);
    expect(declaresOwnTextRenderer("await addTextDocumentToPdf(pdfDoc, {")).toBe(false);
    expect(declaresOwnTextRenderer("// the old addDocumentToPDF is gone")).toBe(false);
  });

  it("no file under app/api/reports declares its own text renderer", () => {
    const offenders = files
      .filter((file) => declaresOwnTextRenderer(fs.readFileSync(file, "utf8")))
      .map(rel);
    expect(offenders).toEqual([]);
  });

  it("the text document routes call the shared renderer and draw no text themselves", () => {
    for (const route of TEXT_DOCUMENT_ROUTES) {
      const source = fs.readFileSync(path.join(ROOT, route), "utf8");
      expect(source, route).toContain('from "@/lib/reports/render-text-document"');
      expect(source, route).toContain("addTextDocumentToPdf(");
      expect(source.includes(".drawText("), `${route} draws text itself`).toBe(false);
      expect(source.includes("StandardFonts"), `${route} embeds a font itself`).toBe(false);
    }
  });
});
