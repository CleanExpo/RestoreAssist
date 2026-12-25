/**
 * RA-7968 - proves every client that must survive a finished-job refusal has a
 * passing test.
 *
 * Entry: `scripts/ci/check-finished-job-clients.mjs`. Importing this file runs nothing.
 *
 * Runs every finished-job-* test file and fails unless the ids given equal the
 * handled ids in config/evidence-client-callers.json, each id has a passing
 * test whose name starts with [id], and nothing failed, was skipped or is todo.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const RUN_LIMIT_MS = 10 * 60_000;

export function handledIds(registry) {
  return Object.values(registry.callers).flatMap((caller) => caller.handled ?? []);
}

/** Every reason the run does not prove the clients. Empty means proved. */
export function clientProblems(asked, registry, report) {
  const handled = handledIds(registry);
  const problems = [];
  for (const id of handled) if (!asked.includes(id)) problems.push(`not asked for: ${id}`);
  for (const id of asked) if (!handled.includes(id)) problems.push(`not in the register: ${id}`);
  for (const id of new Set(asked)) {
    if (asked.filter((other) => other === id).length > 1) problems.push(`asked for twice: ${id}`);
  }
  for (const id of new Set(handled)) {
    if (handled.filter((other) => other === id).length > 1) problems.push(`registered twice: ${id}`);
  }

  const files = report.testResults ?? [];
  const tests = files.flatMap((file) => file.assertionResults ?? []);
  if (report.success !== true) problems.push("the test run did not succeed");
  for (const file of files) {
    if (file.status !== "passed") problems.push(`${file.status}: ${file.name}`);
  }
  for (const test of tests) {
    if (test.status !== "passed") problems.push(`${test.status}: ${test.title}`);
  }
  for (const id of asked) {
    if (!tests.some((test) => test.status === "passed" && test.title.startsWith(`[${id}]`))) {
      problems.push(`no passing test: ${id}`);
    }
  }
  return problems;
}

/** Exit code: 0 proved, 1 not proved, 2 wrong usage. */
export function main() {
  const at = process.argv.indexOf("--clients");
  const asked = (at > 0 ? (process.argv[at + 1] ?? "") : "").split(",").filter(Boolean);
  if (asked.length === 0) {
    console.error("usage: check-finished-job-clients.mjs --clients id,id,...");
    return 2;
  }
  const registry = JSON.parse(
    readFileSync(path.join(repoRoot, "config/evidence-client-callers.json"), "utf8"),
  );
  const dir = mkdtempSync(path.join(tmpdir(), "finished-job-"));
  try {
    const output = path.join(dir, "report.json");
    const run = spawnSync(
      path.join(repoRoot, "node_modules/.bin/vitest"),
      ["run", "--config", "config/vitest.config.js", "--reporter=json", `--outputFile=${output}`, "finished-job-"],
      { cwd: repoRoot, encoding: "utf8", timeout: RUN_LIMIT_MS },
    );
    let report;
    try {
      report = JSON.parse(readFileSync(output, "utf8"));
    } catch {
      console.error(`No readable test report. ${run.error?.message ?? run.stderr ?? ""}`);
      return 1;
    }
    const problems = clientProblems(asked, registry, report);
    if (run.status !== 0) problems.push(`the test runner exited ${run.status ?? run.signal}`);
    if (problems.length > 0) {
      console.error(`FAIL finished-job clients\n  ${problems.join("\n  ")}`);
      return 1;
    }
    console.log(`PASS ${asked.length} finished-job clients, ${report.numPassedTests} tests`);
    return 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
