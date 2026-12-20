#!/usr/bin/env node
// Preflight: the fast checks that CI would fail on, run locally before a push.
//
// Why (20/12/2026, CI cost audit): in the 17/12 21:00 UTC storm one agent pushed
// 31 fix commits to 20 branches in an hour, mostly for the same guard failures
// (RA-7784 env reads, apiErrorMessage error sinks, no-lucide). Every push started
// about 13 workflows: 397 runs that hour. Each of these guards runs in under a
// second here; finding the failure in CI cost a full PR run per attempt.
//
// Usage: npm run preflight            (exit 0 = safe to push)
//        npm run preflight -- --base origin/sandbox
// A check that cannot run here (missing dependency) is reported as SKIPPED and
// makes the exit code 3, so a caller can tell "passed" from "not checked".
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

const args = process.argv.slice(2);
const baseIdx = args.indexOf("--base");
const base = baseIdx >= 0 ? args[baseIdx + 1] : "origin/main";

const GUARDS = [
  ["no-lucide", "scripts/check-no-lucide.mjs"],
  ["no-emoji", "scripts/check-no-emoji.mjs"],
  ["encoding", "scripts/check-encoding.mjs"],
  ["au-english", "scripts/check-au-english.mjs"],
  ["design-tokens", "scripts/check-design-tokens.mjs"],
  ["gst-callers", "scripts/check-gst-callers.mjs"],
  ["api-error-sinks", "scripts/check-api-error-sinks.mjs"],
];

function changedFiles() {
  try {
    const mb = execFileSync("git", ["merge-base", "HEAD", base], { encoding: "utf8" }).trim();
    const out = execFileSync("git", ["diff", "--name-only", "--diff-filter=ACMR", mb], { encoding: "utf8" });
    return out.split("\n").filter(Boolean);
  } catch {
    return null; // shallow clone or unknown base: lint is skipped, not guessed
  }
}

const results = [];
for (const [name, script] of GUARDS) {
  const t = Date.now();
  const r = spawnSync(process.execPath, [script], { encoding: "utf8" });
  const text = `${r.stdout || ""}${r.stderr || ""}`;
  const skipped = r.status !== 0 && /ERR_MODULE_NOT_FOUND|Cannot find (package|module)/.test(text);
  results.push({ name, state: skipped ? "SKIPPED" : r.status === 0 ? "PASS" : "FAIL", ms: Date.now() - t, text });
}

const files = changedFiles();
const lintable = (files || []).filter((f) => /\.(ts|tsx|js|jsx|mjs)$/.test(f) && existsSync(f));
const eslint = "node_modules/.bin/eslint";
if (files === null || !existsSync(eslint)) {
  results.push({ name: "eslint (changed files)", state: "SKIPPED", ms: 0,
    text: files === null ? `cannot diff against ${base}` : "eslint not installed (run npm ci)" });
} else if (lintable.length) {
  const t = Date.now();
  const r = spawnSync(eslint, ["-c", "config/eslint.config.mjs", "--max-warnings", "0", "--no-warn-ignored", ...lintable], { encoding: "utf8" });
  results.push({ name: `eslint (${lintable.length} changed files)`, state: r.status === 0 ? "PASS" : "FAIL", ms: Date.now() - t, text: `${r.stdout || ""}${r.stderr || ""}` });
} else {
  results.push({ name: "eslint (changed files)", state: "PASS", ms: 0, text: "no changed JS/TS files" });
}

for (const r of results) {
  console.log(`${r.state.padEnd(7)} ${r.name} (${r.ms} ms)`);
  if (r.state !== "PASS") console.log(r.text.trim().split("\n").slice(-15).map((l) => `        ${l}`).join("\n"));
}
const failed = results.filter((r) => r.state === "FAIL").length;
const skipped = results.filter((r) => r.state === "SKIPPED").length;
console.log(failed ? `preflight: ${failed} FAILED, do not push` : skipped ? `preflight: passed, ${skipped} not checked` : "preflight: all passed");
process.exit(failed ? 1 : skipped ? 3 : 0);
