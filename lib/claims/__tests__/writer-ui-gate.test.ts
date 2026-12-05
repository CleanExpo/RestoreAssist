/**
 * RA-8899 PR2: no screen offers a writer the server refuses.
 *
 * Every route in WRITER_ROUTES refuses a claim profile whose aiWriters is
 * "unavailable". Codex found a generate control for such a writer twice, on
 * two different screens (the report page tabs, then the New Report resume), so
 * a per-screen fix is not enough. This check derives the client callers of
 * every guarded route and requires each to call claimWritersNotice(), the one
 * owner of the decision, or to sit on the named-limit list below with a reason.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { WRITER_ROUTES } from "@/lib/claims/writer-guard";

const ROOT = path.resolve(__dirname, "../../..");
const CLIENT_DIRS = ["app", "components", "hooks", "lib"];

/** Callers that need no gate, each with the reason. */
const NAMED_LIMITS: Record<string, string> = {
  "components/DetailedReportViewer.tsx":
    "imported by nothing (dead code); asserted below",
  "components/TechnicianInputForm.tsx":
    "imported by nothing (dead code); asserted below",
};

/**
 * Guarded routes no client path segment can name: app/api/reports/route.ts
 * shares its path with the open report list (GET), so a caller cannot be told
 * apart by URL. Its POST has no client caller today.
 */
const UNNAMEABLE = new Set(["app/api/reports/route.ts"]);

function walk(dir: string, out: string[]): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "__tests__" || name.startsWith(".")) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(full);
  }
  return out;
}

const rel = (file: string) => path.relative(ROOT, file).split(path.sep).join("/");

const clientFiles = CLIENT_DIRS.flatMap((d) => walk(path.join(ROOT, d), []))
  .map((file) => ({ file: rel(file), text: readFileSync(file, "utf8") }))
  .filter(({ file }) => !file.startsWith("app/api/"));

/** The last path segment of a guarded route, e.g. "synopsis". */
function segmentOf(route: string): string {
  const parts = route.split("/");
  return parts[parts.length - 2];
}

const callers = WRITER_ROUTES.filter((r) => !UNNAMEABLE.has(r)).flatMap((route) => {
  const seg = segmentOf(route);
  // A URL inside a string or template literal; comments and paths do not count.
  const pattern = new RegExp(`["'\`]/api/reports/[^"'\`\\s]*\\b${seg}\\b`);
  return clientFiles
    .filter(({ text }) => pattern.test(text))
    .map(({ file, text }) => ({ route, file, text }));
});

describe("screens that call a guarded writer ask the claim profile first", () => {
  it("finds the known callers (the scan is not blind)", () => {
    const files = new Set(callers.map((c) => c.file));
    for (const known of [
      "components/InspectionReportViewer.tsx",
      "components/ScopeOfWorksViewer.tsx",
      "components/CostEstimationViewer.tsx",
      "components/ClientSummaryWidget.tsx",
      "app/dashboard/reports/page.tsx",
      "components/reports/weakness-findings-panel.tsx",
    ]) {
      expect(files, known).toContain(known);
    }
  });

  it("every caller calls claimWritersNotice() or is a named limit", () => {
    const ungated = callers
      .filter(({ file, text }) => !NAMED_LIMITS[file] && !/\bclaimWritersNotice\(/.test(text))
      .map(({ route, file }) => `${file} -> ${route}`);
    expect([...new Set(ungated)]).toEqual([]);
  });

  it("each named limit is still imported by nothing", () => {
    for (const limit of Object.keys(NAMED_LIMITS)) {
      const name = path.basename(limit).replace(/\.tsx?$/, "");
      const importers = clientFiles
        .filter(({ file }) => file !== limit)
        .filter(({ text }) => new RegExp(`from ["'][^"']*/${name}["']`).test(text))
        .map(({ file }) => file);
      expect(importers, limit).toEqual([]);
    }
  });

  it("the New Report workflow sends a no-writer job to its job page", () => {
    const workflow = readFileSync(path.join(ROOT, "components/ReportWorkflow.tsx"), "utf8");
    expect(workflow).toMatch(/\bclaimWritersNotice\(/);
  });
});
