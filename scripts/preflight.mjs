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
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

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

const names = (gitArgs, env) =>
  execFileSync("git", gitArgs, { encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024 })
    .split("\0")
    .filter(Boolean);

const LINTABLE = /\.[cm]?[jt]sx?$/;

// The one rule: the guards and eslint read the disk and a push sends HEAD, so a
// run counts only when the disk equals HEAD, whatever the file type. They are
// compared through a throwaway index built from HEAD, which carries no
// assume-unchanged or skip-worktree flag and no cached timestamps, so every
// file is read again. Ignored files are not compared.
const STRICT = [
  "core.fileMode=true",
  "core.symlinks=true",
  "core.fsmonitor=false",
  "core.untrackedCache=false",
  "core.ignoreStat=false",
  "core.sparseCheckout=false",
].flatMap((setting) => ["-c", setting]);

function differsFromHead() {
  const dir = mkdtempSync(path.join(tmpdir(), "preflight-index-"));
  // The child needs the whole environment plus the throwaway index path; this is not app code and lib/env.ts is TypeScript.
  // eslint-disable-next-line no-restricted-syntax
  const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, "index"), GIT_NO_REPLACE_OBJECTS: "1" };
  const git = (...a) => names([...STRICT, ...a], env);
  try {
    git("read-tree", "HEAD");
    git("update-index", "-q", "--refresh");
    return [
      ...git("diff-files", "--name-only", "-z", "--no-renames", "--ignore-submodules=none"),
      ...git("ls-files", "-z", "--others", "--exclude-standard"),
    ];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function changedFiles() {
  try {
    const mb = execFileSync("git", ["merge-base", "HEAD", base], { encoding: "utf8" }).trim();
    return [...new Set([
      // Everything but deletions, so a change of type (symlink to file) is linted too.
      ...names(["diff", "--name-only", "-z", "--no-renames", "--diff-filter=d", mb]),
      ...names(["ls-files", "-z", "--others", "--exclude-standard"]),
    ])];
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
const lintable = (files || []).filter((f) => LINTABLE.test(f) && existsSync(f));
{
  const t = Date.now();
  let state = "PASS";
  let text = "";
  try {
    const differing = [...new Set(differsFromHead())];
    if (differing.length) {
      state = "FAIL";
      text = `commit, stash (git stash -u) or remove these first:\n${differing.join("\n")}`;
    }
  } catch (error) {
    state = "FAIL";
    text = `cannot compare the working tree with HEAD: ${error.message}`;
  }
  results.push({ name: "working tree equals HEAD", state, ms: Date.now() - t, text });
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
