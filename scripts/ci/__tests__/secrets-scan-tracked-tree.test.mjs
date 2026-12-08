// RA-9000 — the local run of GitHub's "Secrets scan (working tree)" step.
// gitleaks is replaced by a stub here (GitHub has none on PATH): these tests pin
// what is scanned, with which arguments, and that an unavailable scan never
// passes. The stub fails when any file it can see holds the word PLANTED.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readScanFromWorkflow } from "../lib/secrets-scan-tracked-tree.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const entry = join(repo, "scripts/ci/secrets-scan-tracked-tree.mjs");
const gitPath = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();

const workflow = [
  "      - name: Secrets scan (working tree)",
  "        run: |",
  "          VERSION=1.2.3",
  "          /tmp/gitleaks version",
  "          /tmp/gitleaks detect --no-git --config .gitleaks.toml --redact --no-banner",
  "",
].join("\n");

function fixture(t, { stubVersion = "1.2.3" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "secrets-scan-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tree = join(root, "tree");
  const bin = join(root, "bin");
  const argsFile = join(root, "args.txt");
  mkdirSync(join(tree, ".github/workflows"), { recursive: true });
  mkdirSync(bin);
  writeFileSync(join(tree, ".github/workflows/pr-checks.yml"), workflow);
  writeFileSync(join(tree, "clean.txt"), "nothing here\n");
  symlinkSync(gitPath, join(bin, "git"));
  const git = (...args) => execFileSync("git", ["-C", tree, ...args], { encoding: "utf8" });
  git("init", "-q");
  git("add", "-A");

  const installStub = () => {
    writeFileSync(
      join(bin, "gitleaks"),
      [
        "#!/bin/sh",
        `if [ "$1" = version ]; then echo ${stubVersion}; exit 0; fi`,
        `printf '%s\\n' "$@" > '${argsFile}'`,
        "/usr/bin/grep -rq PLANTED . && exit 1",
        "exit 0",
        "",
      ].join("\n"),
    );
    chmodSync(join(bin, "gitleaks"), 0o755);
  };
  const scan = (env = {}) =>
    spawnSync(process.execPath, [entry], {
      cwd: tree,
      encoding: "utf8",
      env: { PATH: bin, HOME: root, TMPDIR: root, ...env },
    });
  return { tree, git, installStub, scan, argsFile, bin };
}

test("a hit in a tracked file fails; removing it passes", (t) => {
  const f = fixture(t);
  f.installStub();
  writeFileSync(join(f.tree, "hit.txt"), "PLANTED\n");
  f.git("add", "hit.txt");
  assert.equal(f.scan().status, 1);
  f.git("rm", "-q", "-f", "hit.txt");
  const passed = f.scan();
  assert.equal(passed.status, 0, passed.stderr);
});

test("only the tracked tree is scanned, not untracked local files", (t) => {
  const f = fixture(t);
  f.installStub();
  writeFileSync(join(f.tree, "untracked.txt"), "PLANTED\n");
  assert.equal(f.scan().status, 0);
});

test("runs the workflow's own arguments, adding only --verbose", (t) => {
  const f = fixture(t);
  f.installStub();
  f.scan();
  assert.deepEqual(readFileSync(f.argsFile, "utf8").trim().split("\n"), [
    "detect", "--no-git", "--config", ".gitleaks.toml", "--redact", "--no-banner", "--verbose",
  ]);
});

test("no gitleaks fails and says the tree was not scanned", (t) => {
  const f = fixture(t);
  const result = f.scan();
  assert.equal(result.status, 2);
  assert.match(result.stderr, /NOT SCANNED/);
});

test("no gitleaks on GitHub Actions is reported as not run here", (t) => {
  const f = fixture(t);
  const result = f.scan({ GITHUB_ACTIONS: "true" });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /NOT RUN here/);
});

test("a different gitleaks version fails, on GitHub Actions too", (t) => {
  const f = fixture(t, { stubVersion: "9.9.9" });
  f.installStub();
  assert.equal(f.scan().status, 2);
  assert.equal(f.scan({ GITHUB_ACTIONS: "true" }).status, 2);
});

test("a workflow the scan cannot be read from fails", (t) => {
  const f = fixture(t);
  f.installStub();
  writeFileSync(join(f.tree, ".github/workflows/pr-checks.yml"), "name: x\n");
  const result = f.scan({ PATH: [f.bin].join(delimiter) });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /NOT SCANNED/);
});

test("the real workflow step still yields the version and scan", () => {
  const scan = readScanFromWorkflow(readFileSync(join(repo, ".github/workflows/pr-checks.yml"), "utf8"));
  assert.match(scan.version, /^\d+\.\d+\.\d+$/);
  assert.equal(scan.args[0], "detect");
  assert.ok(scan.args.includes("--no-git"));
  assert.equal(scan.args[scan.args.indexOf("--config") + 1], ".gitleaks.toml");
});

test("npm run lint runs the scan first, before review spends anything", () => {
  const { scripts } = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
  assert.equal(scripts.prelint, "npm run check:secrets");
  assert.equal(scripts["check:secrets"], "node scripts/ci/secrets-scan-tracked-tree.mjs");
});
