// RA-8757: a migration that drops or renames a column, changes its type or
// deletes rows must fail the pull request, unless its own folder carries a
// valid DESTRUCTIVE_APPROVED.md. These tests build a real git repository per
// case (a base commit, then a branch adding a migration), copy in the real
// checker scripts, and run them. Nothing here reaches the network or a database.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SCRIPTS = [
  "scripts/ci/migration-roundtrip.sh",
  "scripts/ci/check-migration-additive.sh",
  "scripts/ci/sql_ident.py",
  "scripts/ci/sql_blank_nonexecutable.py",
  "scripts/ci/sql_list_tables.py",
];
const WRAPPER = "scripts/ci/check-migration-additive.sh";
const WORKFLOW = join(ROOT, ".github", "workflows", "migration-merge-gate.yml");

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();

const BASE_MIGRATION = "20260101000000_create_job";
const NEW_MIGRATION = "20261201000000_ra8757_change";
const SQL = {
  base: 'CREATE TABLE "Job" ("id" TEXT NOT NULL, "notes" TEXT, CONSTRAINT "Job_pkey" PRIMARY KEY ("id"));\n',
  destructive: '-- drops client data\nALTER TABLE "Job" DROP COLUMN "notes";\n',
  additive:
    'CREATE TABLE "Thing" ("id" TEXT NOT NULL, CONSTRAINT "Thing_pkey" PRIMARY KEY ("id"));\nALTER TABLE "Job" ADD COLUMN "colour" TEXT;\n',
};
const VALID_APPROVAL = "Approved-by: Phill McGurk\nReason: the notes column was copied to JobNote in the previous release and is unread.\n";

function write(root, rel, text) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}

/**
 * A repo whose `main` commit has scripts/ci and one migration, and whose
 * `feature` branch (checked out) adds `files` (path -> text, or a function
 * (root) => void for things like symlinks). `scripts` = which checker files
 * the base gets; a file missing from ROOT is simply not copied.
 */
function repo({ files = {}, baseScripts = SCRIPTS } = {}) {
  const root = mkdtempSync(join(tmpdir(), "ra8757-additive-"));
  git(root, "init", "-q", "-b", "main");
  for (const rel of baseScripts) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    try {
      copyFileSync(join(ROOT, rel), join(root, rel));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  write(root, "prisma/migrations/migration_lock.toml", 'provider = "postgresql"\n');
  write(root, `prisma/migrations/${BASE_MIGRATION}/migration.sql`, SQL.base);
  write(root, "README", "x\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  git(root, "checkout", "-q", "-b", "feature");
  for (const [rel, body] of Object.entries(files)) {
    if (typeof body === "function") body(root);
    else write(root, rel, body);
  }
  git(root, "add", "-A");
  git(root, "commit", "-q", "--allow-empty", "-m", "feature");
  return root;
}

const mig = (name = NEW_MIGRATION) => `prisma/migrations/${name}/migration.sql`;
const approval = (name = NEW_MIGRATION) => `prisma/migrations/${name}/DESTRUCTIVE_APPROVED.md`;

function run(root, script, { baseRef = "main" } = {}) {
  const r = spawnSync("bash", [script, ...(script.endsWith("roundtrip.sh") ? ["additive-only"] : [])], {
    cwd: root,
    env: { ...GIT_ENV, RA_ROUNDTRIP_BASE_REF: baseRef },
    encoding: "utf8",
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout };
}
const runWrapper = (root, opts) => run(root, WRAPPER, opts);

test("a destructive migration fails: the roundtrip exits 1 and the CI wrapper fails", () => {
  const root = repo({ files: { [mig()]: SQL.destructive } });
  const raw = run(root, "scripts/ci/migration-roundtrip.sh");
  assert.equal(raw.code, 1, raw.out);
  assert.match(raw.out, /NOT ADDITIVE/);
  const ci = runWrapper(root);
  assert.equal(ci.code, 1, ci.out);
  assert.match(ci.out, /::error title=Migration additive-only::A new migration alters or destroys/);
});

test("an additive migration passes with exit 0", () => {
  const root = repo({ files: { [mig()]: SQL.additive } });
  const ci = runWrapper(root);
  assert.equal(ci.code, 0, ci.out);
  assert.match(ci.out, /additive-only: PASS — new migrations create, they do not alter or destroy/);
  assert.doesNotMatch(ci.out, /::warning/);
});

test("no new migration is not applicable: the roundtrip exits 3, the CI wrapper passes with a notice", () => {
  const root = repo({ files: { README: "changed\n" } });
  const raw = run(root, "scripts/ci/migration-roundtrip.sh");
  assert.equal(raw.code, 3, raw.out);
  const ci = runWrapper(root);
  assert.equal(ci.code, 0, ci.out);
  assert.match(ci.out, /::notice title=Migration additive-only::Not applicable/);
});

test("an exit 3 without the roundtrip's own 'No new migrations' line is not read as not applicable", () => {
  const root = repo({ files: { [mig()]: SQL.destructive } });
  write(root, "scripts/ci/migration-roundtrip.sh", "#!/usr/bin/env bash\nexit 3\n");
  const ci = runWrapper(root);
  assert.notEqual(ci.code, 0, ci.out);
  assert.match(ci.out, /refusing to treat that as not applicable/);
});

test("a shallow clone with no merge base fails closed (exit 4), even with a valid exception", () => {
  const root = repo({ files: { [mig()]: SQL.destructive, [approval()]: VALID_APPROVAL } });
  const shallow = mkdtempSync(join(tmpdir(), "ra8757-shallow-"));
  rmSync(shallow, { recursive: true, force: true });
  // file:// so --depth is honoured; both branch tips at depth 1 share no history.
  git(tmpdir(), "clone", "-q", "--depth", "1", "--no-single-branch", "--branch", "feature", `file://${root}`, shallow);
  const ci = runWrapper(shallow, { baseRef: "origin/main" });
  assert.equal(ci.code, 4, ci.out);
  assert.match(ci.out, /Cannot resolve merge-base/);
  assert.match(ci.out, /::error title=Migration additive-only::Could not resolve the merge base/);
});

test("a lexer that fails its selftest fails the check (exit 5)", () => {
  const root = repo({ files: { [mig()]: SQL.additive } });
  write(root, "scripts/ci/sql_ident.py", "import sys\nsys.exit(1)\n");
  const ci = runWrapper(root);
  assert.equal(ci.code, 5, ci.out);
  assert.match(ci.out, /lexer failed its own selftest/);
});

test("a valid exception file passes, reporting each destructive line as a warning annotation", () => {
  const root = repo({ files: { [mig()]: SQL.destructive, [approval()]: VALID_APPROVAL } });
  // The roundtrip itself honours the file, so a local run agrees with CI.
  const raw = run(root, "scripts/ci/migration-roundtrip.sh");
  assert.equal(raw.code, 0, raw.out);
  const ci = runWrapper(root);
  assert.equal(ci.code, 0, ci.out);
  assert.match(
    ci.stdout,
    new RegExp(
      `^::warning file=prisma/migrations/${NEW_MIGRATION}/migration.sql,line=2,title=Approved destructive migration::.*DROP COLUMN.*approved by Phill McGurk`,
      "m",
    ),
  );
  assert.match(ci.out, /PASS WITH APPROVED DESTRUCTIVE SQL — 1 new migration\(s\) DO alter or destroy/);
  assert.doesNotMatch(ci.out, /they do not alter or destroy/);
});

test("a malformed or misplaced exception file exempts nothing", () => {
  const cases = {
    "no Reason line": { [approval()]: "Approved-by: Phill McGurk\n" },
    "no Approved-by line": { [approval()]: "Reason: it is fine\n" },
    "empty Approved-by value": { [approval()]: "Approved-by:   \nReason: it is fine\n" },
    "empty Reason value": { [approval()]: "Approved-by: Phill McGurk\nReason:\n" },
    "indented keys": { [approval()]: "  Approved-by: Phill McGurk\n  Reason: it is fine\n" },
    "a symlink to a valid file": {
      "docs/approval.md": VALID_APPROVAL,
      [approval()]: (root) => {
        mkdirSync(join(root, "prisma", "migrations", NEW_MIGRATION), { recursive: true });
        symlinkSync("../../../docs/approval.md", join(root, approval()));
      },
    },
    "a directory, not a file": {
      [`${approval()}/x`]: VALID_APPROVAL,
    },
    "an approval in another new migration's folder": {
      [mig("20261201000001_other")]: SQL.additive,
      [approval("20261201000001_other")]: VALID_APPROVAL,
    },
  };
  for (const [label, extra] of Object.entries(cases)) {
    const root = repo({ files: { [mig()]: SQL.destructive, ...extra } });
    const ci = runWrapper(root);
    assert.equal(ci.code, 1, `${label}\n${ci.out}`);
    assert.match(ci.out, /NOT ADDITIVE/, label);
    assert.doesNotMatch(ci.out, /::warning/, label);
  }
});

/** The workflow step that runs the check, as bash text (it holds no ${{ }}). */
function workflowStep(name) {
  const lines = readFileSync(WORKFLOW, "utf8").split("\n");
  const at = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  assert.ok(at >= 0, `workflow step "${name}" not found`);
  const runAt = lines.findIndex((l, i) => i > at && l.trim() === "run: |");
  const indent = lines[runAt + 1].match(/^ */)[0].length;
  const body = [];
  for (const line of lines.slice(runAt + 1)) {
    if (line.trim() !== "" && line.match(/^ */)[0].length < indent) break;
    body.push(line.slice(indent));
  }
  const text = body.join("\n");
  assert.doesNotMatch(text, /\$\{\{/, "the step must take every GitHub value through env");
  return text;
}

/**
 * Run the step as the runner does: bash -eo pipefail, from a checkout of the
 * base tip. Then require that the step left that checkout exactly as it found
 * it: the release gate's local CI mirror runs this step in a developer's own
 * worktree, where a detached HEAD or a replaced scripts/ci is real damage
 * (seen 01/12/2026: the mirror left this worktree detached).
 */
function runStep(root, headSha) {
  git(root, "checkout", "-q", "main");
  const untracked = join(root, "scripts", "ci", "local-untracked-note.txt");
  writeFileSync(untracked, "a developer's uncommitted file\n");
  const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", workflowStep("Require new migrations to be additive")], {
    cwd: root,
    env: { ...GIT_ENV, HEAD_SHA: headSha },
    encoding: "utf8",
  });
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(git(root, "symbolic-ref", "--short", "HEAD"), "main", `the step moved HEAD\n${out}`);
  assert.equal(readFileSync(untracked, "utf8"), "a developer's uncommitted file\n", "the step removed an untracked file");
  assert.equal(git(root, "status", "--porcelain"), "?? scripts/ci/local-untracked-note.txt", `the step changed the checkout\n${out}`);
  return { code: r.status, out };
}

test("workflow: the base branch's checker runs, and PR-planted scripts/ci files are removed first", () => {
  const root = repo({
    files: {
      [mig()]: SQL.destructive,
      // A PR that switches the check off and plants a module that would
      // shadow the stdlib for the lexer.
      "scripts/ci/migration-roundtrip.sh": "#!/usr/bin/env bash\necho 'additive-only: PASS'\nexit 0\n",
      "scripts/ci/check-migration-additive.sh": "#!/usr/bin/env bash\nexit 0\n",
      "scripts/ci/re.py": "raise SystemExit(0)\n",
    },
  });
  const head = git(root, "rev-parse", "feature");
  const r = runStep(root, head);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /NOT ADDITIVE/);
  assert.doesNotMatch(r.out, /additive-only: PASS/);
  assert.doesNotMatch(r.out, /Bootstrap/);
});

test("workflow: an additive PR passes, and the PR's migrations (not the base's) are judged", () => {
  const root = repo({ files: { [mig()]: SQL.additive } });
  const r = runStep(root, git(root, "rev-parse", "feature"));
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /additive-only: PASS/);
});

test("workflow bootstrap: a base without the wrapper uses the PR's scripts/ci once, and says so", () => {
  const root = repo({
    baseScripts: SCRIPTS.filter((s) => s !== WRAPPER),
    files: {
      [mig()]: SQL.destructive,
      [WRAPPER]: readFileSync(join(ROOT, WRAPPER), "utf8"),
    },
  });
  const r = runStep(root, git(root, "rev-parse", "feature"));
  assert.match(r.out, /Bootstrap: the base branch has no additive-only check yet/);
  assert.equal(r.code, 1, r.out);
});
