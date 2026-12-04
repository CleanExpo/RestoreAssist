// Sorts a vitest JSON report into the programme's sections and counts each section's tests.
// The CLI is scripts/test-programme/vitest-by-section.mjs.
//
// Several reports may be given (a targeted re-run). Results merge per TEST, so the counts
// are one result per test, never two, and only evidence clears a failure:
//   - a later "passed" or "failed" replaces the earlier result for that test;
//   - a later skip, or a re-run that does not list the test, leaves the earlier result;
//   - a file that failed outside any test (it did not load, or a hook failed) counts as one
//     failure until a later report shows that file passing with at least one passed test.
// "skipped" counts every test vitest did not run: skipped, pending and todo.
import path from "node:path";
import { SECTIONS, sectionOf } from "../sections.mjs";

function repoPath(name, repoRoot) {
  const rel = path.relative(repoRoot, name).split(path.sep).join("/");
  return rel.startsWith("..") ? name.replace(/\\/g, "/") : rel;
}

/** One report's view of each file. Entries for the same file add up; none replaces another. */
function readReport(report, repoRoot) {
  const files = new Map();
  for (const f of report.testResults) {
    const file = repoPath(f.name, repoRoot);
    const seen = files.get(file) ?? { tests: new Map(), suiteFailed: false, allPassed: true };
    const assertions = f.assertionResults ?? [];
    assertions.forEach((a, i) => {
      const name = a.fullName ?? a.title ?? `#${i}`;
      seen.tests.set(name, [...(seen.tests.get(name) ?? []), a.status]);
    });
    if (f.status === "failed" && !assertions.some((a) => a.status === "failed")) seen.suiteFailed = true;
    if (f.status !== "passed") seen.allPassed = false;
    files.set(file, seen);
  }
  return files;
}

/** Results of the tests sharing one name, in order. A shorter re-run cannot clear a failure. */
function mergeStatuses(earlier = [], later) {
  const partial = later.length < earlier.length;
  return Array.from({ length: Math.max(earlier.length, later.length) }, (_, i) => {
    const was = earlier[i];
    const now = later[i];
    if (now === undefined) return was;
    if (was === undefined) return now;
    const ran = now === "passed" || now === "failed";
    return ran && !(partial && was === "failed") ? now : was;
  });
}

/** Merge reports: returns Map<repoPath, { tests: Map<name, status[]>, suiteFailed }>. */
export function mergeReports(reports, repoRoot) {
  const byFile = new Map();
  for (const report of reports) {
    if (!report || !Array.isArray(report.testResults)) throw new Error("not a vitest JSON report (no testResults array)");
    for (const [file, now] of readReport(report, repoRoot)) {
      const merged = byFile.get(file) ?? { tests: new Map(), suiteFailed: false };
      for (const [name, statuses] of now.tests) merged.tests.set(name, mergeStatuses(merged.tests.get(name), statuses));
      if (now.suiteFailed) merged.suiteFailed = true;
      else if (now.allPassed && [...now.tests.values()].flat().includes("passed")) merged.suiteFailed = false;
      byFile.set(file, merged);
    }
  }
  return byFile;
}

/** Count per section. A file that failed outside its tests counts as one more failed test. */
export function countBySection(byFile) {
  const rows = new Map([...SECTIONS.map((s) => s.id), "tooling"].map((id) => [id, { files: 0, run: 0, passed: 0, failed: 0, skipped: 0 }]));
  for (const [file, { tests, suiteFailed }] of byFile) {
    const r = rows.get(sectionOf(file));
    r.files += 1;
    const statuses = [...tests.values()].flat();
    if (suiteFailed) statuses.push("failed");
    for (const status of statuses) {
      r.run += 1;
      if (status === "passed") r.passed += 1;
      else if (status === "failed") r.failed += 1;
      else r.skipped += 1;
    }
  }
  return rows;
}

export function totals(rows) {
  return [...rows.values()].reduce(
    (t, r) => ({ run: t.run + r.run, passed: t.passed + r.passed, failed: t.failed + r.failed }),
    { run: 0, passed: 0, failed: 0 },
  );
}

const namesAFailure = (f) => f.status === "failed" || (f.assertionResults ?? []).some((a) => a.status === "failed");

/** Why these results are not a pass; an empty list means they are. */
export function refusals(reports, rows) {
  const { passed, failed } = totals(rows);
  const why = [];
  if (failed > 0) why.push(`${failed} failed`);
  if (passed === 0) why.push("no test passed");
  if (reports.some((r) => r.success === false && !r.testResults.some(namesAFailure)))
    why.push("a report says it failed but names no failed test or file (an error outside the tests?)");
  return why;
}

export function toMarkdownRows(rows, source) {
  return [...rows].map(([id, r]) => `| \`${id}\` | capability (vitest, ${r.files} files) | ${r.run} | ${r.passed} | ${r.failed} | ${r.skipped} | ${source} |`);
}
