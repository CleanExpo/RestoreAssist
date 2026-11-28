// Sorts a vitest JSON report into the programme's sections and counts each section's tests.
// The CLI is scripts/test-programme/vitest-by-section.mjs.
//
// Several reports may be given. A later report replaces an earlier one for the same test
// FILE (a targeted re-run), so the counts are always one result per test, never two.
// "skipped" counts every test vitest did not run: skipped, pending and todo.
import path from "node:path";
import { SECTIONS, sectionOf } from "../sections.mjs";

/** Merge reports: returns Map<repoPath, assertionResults[]>. */
export function mergeReports(reports, repoRoot) {
  const byFile = new Map();
  for (const report of reports) {
    if (!report || !Array.isArray(report.testResults)) throw new Error("not a vitest JSON report (no testResults array)");
    for (const f of report.testResults) {
      const rel = path.relative(repoRoot, f.name).split(path.sep).join("/");
      byFile.set(rel.startsWith("..") ? f.name.replace(/\\/g, "/") : rel, {
        assertions: f.assertionResults ?? [],
        fileFailed: f.status === "failed" && (f.assertionResults ?? []).length === 0,
      });
    }
  }
  return byFile;
}

/** Count per section. A file that failed to load (no assertions) counts as one failed test. */
export function countBySection(byFile) {
  const rows = new Map([...SECTIONS.map((s) => s.id), "tooling"].map((id) => [id, { files: 0, run: 0, passed: 0, failed: 0, skipped: 0 }]));
  for (const [file, { assertions, fileFailed }] of byFile) {
    const r = rows.get(sectionOf(file));
    r.files += 1;
    if (fileFailed) {
      r.run += 1;
      r.failed += 1;
      continue;
    }
    for (const a of assertions) {
      r.run += 1;
      if (a.status === "passed") r.passed += 1;
      else if (a.status === "failed") r.failed += 1;
      else r.skipped += 1;
    }
  }
  return rows;
}

export function toMarkdownRows(rows, source) {
  return [...rows].map(([id, r]) => `| \`${id}\` | capability (vitest, ${r.files} files) | ${r.run} | ${r.passed} | ${r.failed} | ${r.skipped} | ${source} |`);
}
