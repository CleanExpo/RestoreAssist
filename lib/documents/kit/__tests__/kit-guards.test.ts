import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { pdfSafe } from "../primitives/base";
import { emitRenderEvent, resetRenderEventWarnings } from "../render-event";
import { findUnlistedPhotos, SYNTHETIC_JOB } from "../testing/synthetic-job";

const KIT = path.resolve(__dirname, "..");
const REPO = path.resolve(KIT, "../../..");
const SURFACE_FILES = [
  "primitives/base.ts",
  "primitives/labels.ts",
  "primitives/marks.ts",
  "primitives/blocks.ts",
  "logo-cache.ts",
];

/** Every exported interface's member names, and every exported function's parameter names. */
function kitSurface(): { options: Record<string, string[]>; params: Record<string, string[]> } {
  const options: Record<string, string[]> = {};
  const params: Record<string, string[]> = {};
  for (const rel of SURFACE_FILES) {
    const file = path.join(KIT, rel);
    const src = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const exported = (n: ts.Node) =>
      ts.canHaveModifiers(n) && (ts.getModifiers(n) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    src.forEachChild((node) => {
      if (ts.isInterfaceDeclaration(node) && exported(node)) {
        options[node.name.text] = node.members.map((m) => (m.name ? m.name.getText(src) : "")).filter(Boolean);
      }
      if (ts.isFunctionDeclaration(node) && exported(node) && node.name) {
        params[node.name.text] = node.parameters.map((p) => p.name.getText(src));
      }
    });
  }
  return { options, params };
}

/**
 * Kit modules a source file imports, other than the phase 0 logo loader.
 * Each specifier is resolved against the importing file, so alias, relative
 * and dynamic forms are all caught. `file` is repo-relative.
 */
export function kitImportViolations(source: string, file: string): string[] {
  const found: string[] = [];
  const specifiers = source.matchAll(
    /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)(['"`])([^'"`]+)\1/gm,
  );
  for (const m of specifiers) {
    const spec = m[2];
    let target: string;
    if (spec.startsWith("@/")) target = spec.slice(2);
    else if (spec.startsWith(".")) target = path.posix.normalize(path.posix.join(path.posix.dirname(file), spec));
    else continue;
    const rel = target.replace(/\.(ts|tsx|js|jsx|mjs|cjs)$/, "").replace(/\/index$/, "");
    if ((rel === "lib/documents/kit" || rel.startsWith("lib/documents/kit/")) && rel !== "lib/documents/kit/logo") {
      found.push(rel);
    }
  }
  return found;
}

describe("RA-9032 kit guards", () => {
  it("[K04] the kit's option keys match the reviewed list: a new key must be reviewed before it ships", () => {
    expect(kitSurface().options).toEqual({
      KitFonts: ["sans", "sansBold", "mono", "monoBold"],
      Drawn: ["height", "degraded"],
      TextLine: ["text", "size"],
      StatusLabelOptions: ["x", "top", "status", "align"],
      JobThreadOptions: ["x", "top", "width", "step", "brand", "variant"],
      StateMarkOptions: ["cx", "cy", "radius", "fill"],
      StateCellOptions: ["x", "baseline", "fill", "word", "maxWidth", "size"],
      ProseOptions: ["x", "top", "width", "text", "size", "bold"],
      RailEntry: ["head", "note"],
      RailOptions: ["x", "top", "entries", "brand", "minHeight"],
      PlateOptions: ["x", "top", "width", "plateId", "title", "meta", "frameHeight", "image"],
      Fact: ["label", "value"],
      FactGridOptions: ["x", "top", "width", "columns", "facts"],
      Signatory: ["name", "lines", "signature"],
      AuthorityOptions: ["x", "top", "width", "signatories"],
      FooterOptions: ["x", "bottom", "width", "left", "centre", "right"],
      LogoCache: ["load", "loadAndEmbed"],
    });
  });

  it("[K05] no kit export takes a viewer or permission input", () => {
    const { options, params } = kitSurface();
    const names = [...Object.values(options).flat(), ...Object.values(params).flat()].map((n) => n.toLowerCase());
    for (const banned of ["audience", "role", "canseemoney", "clientcopy", "permission"]) {
      expect(names.filter((n) => n.includes(banned)), banned).toEqual([]);
    }
    expect(Object.keys(params).length).toBeGreaterThan(10);
  });

  it("[K10] nothing outside the kit imports a kit module other than the logo loader", () => {
    // Positive controls: alias, relative from a sibling folder, dynamic and side-effect forms.
    const from = "lib/documents/report/foo.ts";
    expect(kitImportViolations(`import { drawRail } from "@/lib/documents/kit/primitives/blocks";`, from)).toEqual([
      "lib/documents/kit/primitives/blocks",
    ]);
    expect(kitImportViolations(`import { drawRail } from '../kit/primitives/blocks'`, from)).toEqual([
      "lib/documents/kit/primitives/blocks",
    ]);
    expect(kitImportViolations(`const m = await import("../kit/logo-cache.ts")`, from)).toEqual(["lib/documents/kit/logo-cache"]);
    expect(kitImportViolations(`import "../kit/tokens";`, from)).toEqual(["lib/documents/kit/tokens"]);
    expect(kitImportViolations(`export * from "../documents/kit";`, "lib/other/x.ts")).toEqual(["lib/documents/kit"]);
    // Negative controls: the logo loader, and a look-alike folder, are allowed.
    expect(kitImportViolations(`import { loadLogo } from "@/lib/documents/kit/logo";`, from)).toEqual([]);
    expect(kitImportViolations(`import { loadLogo } from "../kit/logo";`, from)).toEqual([]);
    expect(kitImportViolations(`import x from "../kitchen/plan";`, from)).toEqual([]);

    const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
      cwd: REPO,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    })
      .split("\n")
      .filter((f) => /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(f) && !f.startsWith("lib/documents/kit/"));
    expect(files.length).toBeGreaterThan(1000);
    const violations = files.flatMap((f) => {
      let source: string;
      try {
        source = readFileSync(path.join(REPO, f), "utf8");
      } catch {
        return [];
      }
      return kitImportViolations(source, f).map((v) => `${f}: ${v}`);
    });
    expect(violations).toEqual([]);
  });

  it("[K15] a photo/absent degradation is logged with its own reason, not other", () => {
    resetRenderEventWarnings();
    const info = vi.fn();
    const warn = vi.fn();
    emitRenderEvent(
      {
        docType: "report",
        organisationId: null,
        actorUserId: "system",
        pages: 3,
        bytes: 1000,
        durationMs: 12,
        logoOutcome: "none",
        degraded: [
          { part: "photo", reason: "absent" },
          { part: "signature", reason: "absent" },
          { part: "text", reason: "dropped-glyphs" },
          { part: "text", reason: "broken-token" },
        ],
      },
      { info, warn },
    );
    expect(info.mock.calls[0][1].degraded).toEqual([
      { part: "photo", reason: "absent" },
      { part: "signature", reason: "absent" },
      { part: "text", reason: "dropped-glyphs" },
      { part: "text", reason: "broken-token" },
    ]);
    expect(warn).toHaveBeenCalledTimes(4);
  });

  it("[K22] pdfSafe keeps what the standard fonts draw and drops what they cannot", () => {
    const kept = ["—", "–", "‘", "’", "“", "”", "€", "·", "é", " ", "A", "~"];
    for (const ch of kept) expect(pdfSafe(`a${ch}b`), `U+${ch.codePointAt(0)?.toString(16)}`).toBe(`a${ch}b`);
    const dropped = ["\u001F", "\u007F", "\u009F", "ā", "ō", "😀", "→"];
    for (const ch of dropped) expect(pdfSafe(`a${ch}b`), `U+${ch.codePointAt(0)?.toString(16)}`).toBe("ab");
    expect(pdfSafe("  line one\r\n\tline two  ")).toBe("line one line two");
    expect(pdfSafe(null)).toBe("");
    expect(pdfSafe(undefined)).toBe("");
    expect(pdfSafe(18.5)).toBe("18.5");
    expect(pdfSafe("O’Brien")).toBe("O’Brien");
  });

  it("[K24] the photo manifest check rejects a photo that is not listed", () => {
    expect(findUnlistedPhotos(SYNTHETIC_JOB)).toEqual([]);
    expect(findUnlistedPhotos({ photos: [{ id: "E-01" }, { id: "IMG_4471" }] })).toEqual(["$.photos[1]"]);
  });
});
