/**
 * RA-8899 spec §26.2 (Amendment 4): reportStandard() in
 * lib/claims/claim-profiles.ts is the one owner of the standard a report
 * names. A second caller of reportAlignedStandard() is how an inspection stamp
 * made a water report's PDF header cite S540 (Codex review round 2). Call the
 * owner, never the underlying function.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../../..");
const SCAN_DIRS = ["app", "lib", "components"];

/** Files that may call each function, by exact path, with the reason. */
const ALLOWED: Record<string, Record<string, string>> = {
  reportAlignedStandard: {
    "lib/nir-standards-mapping.ts": "defines it",
    "lib/claims/claim-profiles.ts": "the owner, reportStandard()",
  },
  alignedStandardForClaimType: {
    "lib/nir-standards-mapping.ts": "defines it and reportAlignedStandard uses it",
    "app/api/media/[id]/seo/route.ts":
      "inspection photo alt text, not a report output (spec §26.3 named limit)",
    "app/dev/report-experience/canary/page.tsx": "dev canary, literal water",
  },
};

const CALL = (fn: string) => new RegExp(`\\b${fn}\\s*\\(`);

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "__tests__" || name.startsWith("."))
      continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name))
      out.push(full);
  }
}

/** Every file (by repo path) that calls fn and is not allow-listed for it. */
function offenders(sources: Map<string, string>, fn: string): string[] {
  const allowed = ALLOWED[fn];
  const found: string[] = [];
  for (const [rel, text] of sources) {
    if (rel in allowed) continue;
    if (CALL(fn).test(text)) found.push(rel);
  }
  return found.sort();
}

function repoSources(): Map<string, string> {
  const files: string[] = [];
  for (const dir of SCAN_DIRS) walk(path.join(ROOT, dir), files);
  const sources = new Map<string, string>();
  for (const file of files) {
    sources.set(
      path.relative(ROOT, file).split(path.sep).join("/"),
      readFileSync(file, "utf8"),
    );
  }
  return sources;
}

describe("one owner for the standard a report names", () => {
  const sources = repoSources();

  it("scans the real tree", () => {
    expect(sources.size).toBeGreaterThan(100);
  });

  it.each(Object.keys(ALLOWED))("only allow-listed files call %s", (fn) => {
    expect(offenders(sources, fn)).toEqual([]);
  });

  it("the owner calls reportAlignedStandard and the readers call the owner", () => {
    expect(sources.get("lib/claims/claim-profiles.ts")).toMatch(
      CALL("reportAlignedStandard"),
    );
    for (const reader of [
      "lib/generate-iicrc-report-pdf.ts",
      "app/dashboard/reports/[id]/page.tsx",
      "app/portal/insurer/[token]/page.tsx",
    ]) {
      expect(sources.get(reader), reader).toMatch(CALL("reportStandard"));
    }
  });

  it("a planted second caller is caught (positive control)", () => {
    const planted = new Map(sources);
    planted.set(
      "app/api/planted/route.ts",
      "const s = reportAlignedStandard(report.inspection?.claimType, h);",
    );
    expect(offenders(planted, "reportAlignedStandard")).toEqual([
      "app/api/planted/route.ts",
    ]);
  });
});
