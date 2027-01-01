#!/usr/bin/env node
// Preflight: the fast checks that CI would fail on, run locally before a push.
//
// Why (20/12/2026, CI cost audit): in the 17/12 21:00 UTC storm one agent pushed
// 31 fix commits to 20 branches in an hour, mostly for the same guard failures
// (RA-7784 env reads, apiErrorMessage error sinks, no-lucide). Every push started
// about 13 workflows: 397 runs that hour. Each of these guards runs in under a
// second here; finding the failure in CI cost a full PR run per attempt.
//
// Usage: npm run preflight
//        npm run preflight -- --base origin/sandbox   (or --base=<ref>)
// Exit 0: every check here passed. 1: a check failed. 2: usage error. 3: a check
// could not run here (missing dependency) and is reported as SKIPPED.
//
// Lint is stricter than CI: `npm run lint` allows warnings across the repository,
// preflight allows none in a changed file. If you edit a file that already has
// warnings, fix them, or disable the one rule on that line and say why.
// Type-check, tests and the build are not run here.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

function usage() {
  console.error("usage: npm run preflight -- [--base <ref> | --base=<ref>]");
  process.exit(2);
}

/** The one option. Anything else, a repeat or a missing value is refused. */
function parseBase(args) {
  let base;
  for (let i = 0; i < args.length; i++) {
    let value;
    if (args[i] === "--base") value = args[++i];
    else if (args[i].startsWith("--base=")) value = args[i].slice("--base=".length);
    else usage();
    if (base !== undefined || !value || value.startsWith("-")) usage();
    base = value;
  }
  return base ?? "origin/main";
}

const base = parseBase(process.argv.slice(2));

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

// Child git processes need the whole environment; this is not app code and lib/env.ts is TypeScript.
// eslint-disable-next-line no-restricted-syntax
const gitEnv = { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" };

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
  const env = { ...gitEnv, GIT_INDEX_FILE: path.join(dir, "index") };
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

// Files the branch changed in the committed tree, which is what GitHub lints.
// Null when the base is unknown (shallow clone): lint is skipped, not guessed.
function changedFiles() {
  try {
    const mb = execFileSync("git", ["merge-base", "HEAD", base], { encoding: "utf8", env: gitEnv }).trim();
    // Everything but deletions, so a change of type (symlink to file) is linted too.
    return names(["diff", "--name-only", "-z", "--no-renames", "--ignore-submodules=none", "--diff-filter=d", mb, "HEAD"], gitEnv);
  } catch {
    return null;
  }
}

/** Every path in HEAD with its mode: 100644/100755 file, 120000 link, 160000 submodule. */
function headModes() {
  return new Map(names(["ls-tree", "-r", "-z", "HEAD"], gitEnv).map((entry) => {
    const tab = entry.indexOf("\t");
    return [entry.slice(tab + 1), entry.slice(0, 6)];
  }));
}

const isFile = (mode) => mode === "100644" || mode === "100755";

// Whether a path, following links as committed, ends at a committed file. A link
// to an ignored, outside, missing or differently-cased target works here and not
// on GitHub.
function endsAtFile(file, modes) {
  let at = file;
  for (let hops = 0; modes.get(at) === "120000" && hops < 32; hops++) {
    let target;
    try {
      target = readlinkSync(at);
    } catch {
      return false;
    }
    if (path.posix.isAbsolute(target)) return false;
    at = path.posix.normalize(path.posix.join(path.posix.dirname(at), target));
  }
  return isFile(modes.get(at));
}

// The list is ESLint's own: a path is linted when the repository config takes it,
// as `eslint .` would. Every committed link it takes is included even when
// unchanged, because deleting or editing its target changes what CI reads.
// Nothing ESLint takes is dropped: it is linted, or it is returned as broken.
async function lintList(changed) {
  const { ESLint } = await import("eslint");
  const eslintApi = new ESLint({ overrideConfigFile: "config/eslint.config.mjs" });
  const modes = headModes();
  const links = [...modes.keys()].filter((file) => modes.get(file) === "120000");
  const targets = [];
  const broken = [];
  for (const file of new Set([...changed, ...links])) {
    if (await eslintApi.isPathIgnored(file)) continue;
    (endsAtFile(file, modes) ? targets : broken).push(file);
  }
  return { targets, broken };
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
} else {
  const t = Date.now();
  let name = "eslint (changed files)";
  let state = "PASS";
  let text = "";
  try {
    const { targets, broken } = await lintList(files);
    name = `eslint (${targets.length} files)`;
    if (targets.length) {
      const r = spawnSync(eslint, ["-c", "config/eslint.config.mjs", "--max-warnings", "0", "--", ...targets], { encoding: "utf8" });
      if (r.status !== 0) {
        state = "FAIL";
        text = `${r.stdout || ""}${r.stderr || ""}`;
      }
    }
    if (broken.length) {
      state = "FAIL";
      text += `\nnot a file or a link to a committed file, so CI's eslint would not read it as this machine does:\n${broken.join("\n")}`;
    }
  } catch (error) {
    state = "FAIL";
    text = `cannot build the lint list: ${error.message}`;
  }
  results.push({ name, state, ms: Date.now() - t, text });
}

for (const r of results) {
  console.log(`${r.state.padEnd(7)} ${r.name} (${r.ms} ms)`);
  if (r.state !== "PASS") console.log(r.text.trim().split("\n").slice(-15).map((l) => `        ${l}`).join("\n"));
}
const failed = results.filter((r) => r.state === "FAIL").length;
const skipped = results.filter((r) => r.state === "SKIPPED").length;
console.log(failed ? `preflight: ${failed} FAILED, do not push` : skipped ? `preflight: passed, ${skipped} not checked` : "preflight: all passed");
process.exit(failed ? 1 : skipped ? 3 : 0);
