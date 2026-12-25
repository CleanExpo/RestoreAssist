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
if (!base || base.startsWith("-")) {
  console.error("usage: npm run preflight -- [--base <ref>]");
  process.exit(2);
}

const GUARDS = [
  ["no-lucide", "scripts/check-no-lucide.mjs"],
  ["no-emoji", "scripts/check-no-emoji.mjs"],
  ["encoding", "scripts/check-encoding.mjs"],
  ["au-english", "scripts/check-au-english.mjs"],
  ["design-tokens", "scripts/check-design-tokens.mjs"],
  ["gst-callers", "scripts/check-gst-callers.mjs"],
  ["api-error-sinks", "scripts/check-api-error-sinks.mjs"],
];

const names = (...gitArgs) =>
  execFileSync("git", gitArgs, { encoding: "utf8" }).split("\0").filter(Boolean);

const LINTABLE = /\.[cm]?[jt]sx?$/;

// eslint reads the working tree. `split` lists files whose committed or staged
// copy is not the one on disk, so a clean lint would say nothing about them.
function changedFiles() {
  try {
    const mb = execFileSync("git", ["merge-base", "HEAD", base], { encoding: "utf8" }).trim();
    const list = (...a) => names("diff", "--name-only", "-z", "--no-renames", ...a);
    const untracked = names("ls-files", "-z", "--others", "--exclude-standard");
    const committed = new Set(list(mb, "HEAD"));
    const staged = new Set(list("--cached", "HEAD"));
    const split = [
      ...list("HEAD").filter((f) => committed.has(f)),
      ...list().filter((f) => staged.has(f)),
    ];
    return {
      changed: [...new Set([...list("--diff-filter=ACM", mb), ...untracked])],
      split: [...new Set(split)].filter((f) => LINTABLE.test(f)),
    };
  } catch {
    return null; // shallow clone or unknown base: lint is skipped, not guessed
  }
}

// SKIPPED only when the guard never started because an installed package is
// absent. A missing script, or a finding that mentions a module, is a FAIL.
function neverStarted(r) {
  if (r.status === 0 || r.stdout) return false;
  const hit = /(?:\[ERR_MODULE_NOT_FOUND\]: Cannot find package|^Error: Cannot find module) '((?:@[\w.-]+\/)?\w[\w.-]*)/m.exec(r.stderr || "");
  return hit !== null && !existsSync(`node_modules/${hit[1]}`);
}

const results = [];
for (const [name, script] of GUARDS) {
  const t = Date.now();
  const r = spawnSync(process.execPath, [script], { encoding: "utf8" });
  const text = `${r.stdout || ""}${r.stderr || ""}`;
  results.push({ name, state: neverStarted(r) ? "SKIPPED" : r.status === 0 ? "PASS" : "FAIL", ms: Date.now() - t, text });
}

const files = changedFiles();
const lintable = (files?.changed || []).filter((f) => LINTABLE.test(f) && existsSync(f));
if (files?.split.length) {
  results.push({ name: "working tree matches what would be pushed", state: "FAIL", ms: 0,
    text: `commit or stash these first:\n${files.split.join("\n")}` });
}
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
