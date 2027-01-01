// RA-8757: a migration that drops or renames a column, changes its type or
// deletes rows must fail the pull request, unless its own folder carries a
// valid DESTRUCTIVE_APPROVED.md. These tests build a real git repository per
// case (a base commit, then a branch adding a migration), copy in the real
// checker scripts, and run them. Nothing here reaches the network or a database.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SCRIPTS = [
  "scripts/ci/migration-roundtrip.sh",
  "scripts/ci/check-migration-additive.sh",
  "scripts/ci/sql_ident.py",
  "scripts/ci/sql_find_destructive.py",
];
const WRAPPER = "scripts/ci/check-migration-additive.sh";
const WORKFLOW = join(ROOT, ".github", "workflows", "migration-additive-check.yml");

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
  base:
    'CREATE TABLE "Job" ("id" TEXT NOT NULL, "notes" TEXT, CONSTRAINT "Job_pkey" PRIMARY KEY ("id"));\n' +
    'CREATE POLICY "tenant" ON "Job" USING (true);\n',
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

function run(root, script, { baseRef = "main", env = {} } = {}) {
  const r = spawnSync("bash", [script, ...(script.endsWith("roundtrip.sh") ? ["additive-only"] : [])], {
    cwd: root,
    env: { ...GIT_ENV, RA_ROUNDTRIP_BASE_REF: baseRef, ...env },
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

// Codex discovery, class line-oriented-sql-scan: a per-line grep let a
// statement split across lines through. Every destructive form, with EACH
// whitespace gap in turn replaced by a line break, must still fail.
const DESTRUCTIVE_FORMS = [
  'DROP TABLE "Job";',
  'ALTER TABLE "Job" DROP COLUMN "notes";',
  'ALTER TABLE "Job" DROP "notes";',
  'ALTER TABLE "Job" DROP CONSTRAINT "Job_pkey";',
  'DROP INDEX IF EXISTS "Job_idx";',
  'DROP TYPE "Mood";',
  'DROP SCHEMA "old";',
  'DROP SEQUENCE "Job_seq";',
  'DROP VIEW "JobView";',
  'DROP TRIGGER "t" ON "Job";',
  'DROP FUNCTION "f"();',
  'ALTER TABLE "Job" RENAME TO "OldJob";',
  'ALTER TABLE "Job" RENAME COLUMN "notes" TO "old_notes";',
  'ALTER TABLE "Job" ALTER COLUMN "notes" TYPE VARCHAR(10);',
  'ALTER TABLE "Job" ALTER COLUMN "notes" SET NOT NULL;',
  'TRUNCATE "Job";',
  'DELETE FROM "Job";',
];

test("a destructive statement split across lines still fails, at every gap", () => {
  const variants = [];
  for (const form of DESTRUCTIVE_FORMS) {
    const gaps = [...form.matchAll(/ /g)].map((m) => m.index);
    for (const at of gaps) variants.push(`${form.slice(0, at)}\n  ${form.slice(at + 1)}`);
  }
  assert.ok(variants.length > 40, `only ${variants.length} variants`);
  // One repository per variant would take minutes; one migration per variant,
  // all in one branch, gives each its own file and its own verdict line.
  const files = {};
  variants.forEach((sql, i) => {
    files[mig(`2026120100${String(i).padStart(4, "0")}_split`)] = `${sql}\n`;
  });
  const root = repo({ files });
  const ci = runWrapper(root);
  assert.equal(ci.code, 1, ci.out);
  const flagged = new Set([...ci.out.matchAll(/NOT ADDITIVE — prisma\/migrations\/(\S+)\/migration\.sql/g)].map((m) => m[1]));
  const missed = variants.filter((_, i) => !flagged.has(`2026120100${String(i).padStart(4, "0")}_split`));
  assert.deepEqual(missed, [], "split statements the check let through");
});

test("a column type change is matched within its statement, not across a later CREATE TYPE", () => {
  const root = repo({
    files: { [mig()]: 'ALTER TABLE "Job" ALTER COLUMN "notes" SET DEFAULT \'x\';\nCREATE TYPE "Mood" AS ENUM (\'ok\');\n' },
  });
  const ci = runWrapper(root);
  assert.equal(ci.code, 0, ci.out);
});

// Codex discovery, class quoted-identifier-boundary: the pattern guessed where
// a name starts and ends. `[^;]` stopped at a semicolon inside a quoted name,
// `"?[A-Za-z_]` missed a quoted name starting with a digit and a non-ASCII
// bare name, and `\s+` missed a quoted name written with no space before it.
// All of these are valid Postgres, so each must fail.
test("a destructive statement with an unusual but valid name or spacing still fails", () => {
  const cases = [
    'ALTER TABLE "Job" ALTER COLUMN "note;old" TYPE VARCHAR(12);',
    'ALTER TABLE "Job" ALTER COLUMN "a;b" SET DATA TYPE int;',
    'ALTER TABLE "Job" DROP "1";',
    'ALTER TABLE "Job" DROP été;',
    'ALTER TABLE "Job" DROP"notes";',
    'ALTER TABLE "Job" ALTER COLUMN"notes"TYPE"Mood";',
    'ALTER TABLE "Job" ALTER COLUMN "a" TYPE"Mood";',
  ];
  const files = {};
  cases.forEach((sql, i) => {
    files[mig(`2026120200${String(i).padStart(4, "0")}_names`)] = `${sql}\n`;
  });
  const ci = runWrapper(repo({ files }));
  assert.equal(ci.code, 1, ci.out);
  const flagged = new Set([...ci.out.matchAll(/NOT ADDITIVE — prisma\/migrations\/(\S+)\/migration\.sql/g)].map((m) => m[1]));
  const missed = cases.filter((_, i) => !flagged.has(`2026120200${String(i).padStart(4, "0")}_names`));
  assert.deepEqual(missed, [], "statements the check let through");
});

// Codex discovery and advisor review, class false-new-table-exemption, found
// THREE times (IF NOT EXISTS; another schema, a line break in a name,
// search_path; then a search_path name built at run time with ||). The
// exemption for a DROP POLICY on "a table this branch creates" had to decide
// which table an unqualified name means, and a static check cannot know the
// active schema. The exemption is gone: every DROP POLICY in a new migration
// is reported, and a deliberate one carries DESTRUCTIVE_APPROVED.md.
test("no DROP POLICY is exempt, whatever the branch creates", () => {
  const cases = [
    'CREATE TABLE "Thing" ("id" TEXT NOT NULL);\nDROP POLICY IF EXISTS "p" ON "Thing";\nCREATE POLICY "p" ON "Thing" USING (true);\n',
    'CREATE TABLE IF NOT EXISTS "Job" ("id" TEXT);\nDROP POLICY "tenant" ON "Job";\n',
    'CREATE SCHEMA "s";\nCREATE TABLE "s"."Job" ("id" TEXT);\nDROP POLICY "tenant" ON "Job";\n',
    'CREATE TABLE "x\nJob" ("id" TEXT);\nDROP POLICY "tenant" ON "Job";\n',
    'CREATE TABLE "Thing" ("id" TEXT);\nSET search_path TO auth;\nDROP POLICY "p" ON "Thing";\n',
    "CREATE TABLE \"Thing\" (\"id\" int);\nSELECT set_config('search' || '_path', 'auth', false);\nDROP POLICY \"tenant\" ON \"Thing\";\n",
  ];
  for (const sql of cases) {
    const ci = runWrapper(repo({ files: { [mig()]: sql } }));
    assert.equal(ci.code, 1, `${sql}\n${ci.out}`);
    assert.match(ci.out, /NOT ADDITIVE/);
  }
  // Nothing outside the migration can switch an exemption back on.
  const env = runWrapper(repo({ files: { [mig()]: 'DROP POLICY "tenant" ON "Job";\n' } }), { env: { NEW_TABLES: "Job" } });
  assert.equal(env.code, 1, env.out);
});

test("a deliberate DROP POLICY passes with a valid exception file", () => {
  const root = repo({
    files: {
      [mig()]: 'CREATE TABLE "Thing" ("id" TEXT NOT NULL);\nDROP POLICY IF EXISTS "p" ON "Thing";\nCREATE POLICY "p" ON "Thing" USING (true);\n',
      [approval()]: VALID_APPROVAL,
    },
  });
  const ci = runWrapper(root);
  assert.equal(ci.code, 0, ci.out);
  assert.match(ci.out, /::warning file=prisma\/migrations\/[^,]+,line=2,title=Approved destructive migration::/);
});

// Codex discovery, class dynamic-sql-hidden-by-literal-blanking: string
// literals were blanked before the match, on the assumption that a literal
// never runs. EXECUTE '...', DO '...' and a function body in '...' all run. The
// matcher now sees literals (comments stay blanked), and EXECUTE of a built
// string, which no pattern can read, is reported as dynamic SQL.
test("destructive SQL inside a string that runs is still found, and EXECUTE of a built string fails", () => {
  const cases = [
    "DO $$ BEGIN EXECUTE 'DROP TABLE \"Job\"'; END $$;\n",
    "DO 'BEGIN DROP TABLE \"Job\"; END';\n",
    "CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS 'BEGIN DROP TABLE \"Job\"; END';\nSELECT f();\n",
    "DO $$ BEGIN EXECUTE 'DR' || 'OP TABLE \"Job\"'; END $$;\n",
    "DO $$ BEGIN EXECUTE format('%s %s', 'DROP', 'TABLE \"Job\"'); END $$;\n",
  ];
  for (const sql of cases) {
    const ci = runWrapper(repo({ files: { [mig()]: sql } }));
    assert.equal(ci.code, 1, `${sql}\n${ci.out}`);
  }
});

test("controls: trigger EXECUTE FUNCTION, GRANT EXECUTE ON and a DROP in a comment stay green", () => {
  const sql =
    'CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;\n' +
    'CREATE TRIGGER "t1" BEFORE INSERT ON "Job" FOR EACH ROW EXECUTE FUNCTION f();\n' +
    'CREATE TRIGGER "t2" BEFORE UPDATE ON "Job" FOR EACH ROW EXECUTE PROCEDURE f();\n' +
    "GRANT EXECUTE ON FUNCTION f() TO authenticated;\n" +
    "REVOKE EXECUTE ON FUNCTION f() FROM anon;\n" +
    '-- DROP TABLE "Job" was considered and rejected\n';
  const ci = runWrapper(repo({ files: { [mig()]: sql } }));
  assert.equal(ci.code, 0, ci.out);
});

// Codex discovery, class newline-migration-name: `ls` and `read` split a folder
// name holding a newline, so its SQL was never read. Names are allow-listed.
test("a migration folder whose name is outside [A-Za-z0-9_] fails (exit 6) before any SQL is judged", () => {
  for (const name of ["20261201000000_new\n::error::injected", "20261201000000 spaced", "20261201000000_dot.x"]) {
    const root = repo({ files: { [`prisma/migrations/${name}/migration.sql`]: 'DROP TABLE "Job";\n' } });
    const ci = runWrapper(root);
    assert.equal(ci.code, 6, `${JSON.stringify(name)}\n${ci.out}`);
    assert.match(ci.out, /::error title=Migration additive-only::A migration folder name is outside/, name);
    assert.doesNotMatch(ci.out, /additive-only: PASS/, name);
  }
});

test("positive control: every migration folder in this repository fits the allow-list", () => {
  // Directories only, as the script lists them (Prisma ignores files here).
  const names = readdirSync(join(ROOT, "prisma", "migrations"), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
  assert.ok(names.length > 200, `only ${names.length} folders`);
  assert.deepEqual(names.filter((n) => !/^[A-Za-z0-9_]+$/.test(n)), []);
});

test("a destructive-statement matcher that fails its selftest fails the check (exit 5)", () => {
  const root = repo({ files: { [mig()]: SQL.additive } });
  write(root, "scripts/ci/sql_find_destructive.py", "import sys\nsys.exit(1)\n");
  const ci = runWrapper(root);
  assert.equal(ci.code, 5, ci.out);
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

// Codex discovery, class mutable-pr-workflow: under pull_request GitHub runs
// the PR's own copy of the workflow, so a PR could edit this job into a no-op.
// pull_request_target runs the BASE branch's copy; the PR tree is only data.
test("workflow: it runs the base branch's copy (pull_request_target), read-only, and never checks out PR code", () => {
  const text = readFileSync(WORKFLOW, "utf8");
  const on = text.slice(text.indexOf("\non:\n"), text.indexOf("\npermissions:"));
  assert.match(on, /^  pull_request_target:\n    branches: \[main\]$/m);
  assert.doesNotMatch(on, /^  pull_request:/m, "a pull_request trigger runs the PR's own copy of this file");
  assert.match(text, /\npermissions:\n  contents: read\n\n/, "top-level permissions must be contents: read and nothing else");
  assert.doesNotMatch(text.replace(/^#.*$/gm, ""), /secrets\./, "no secrets");
  assert.doesNotMatch(text.replace(/^#.*$/gm, ""), /^[ \t]+permissions:/m, "no job may widen permissions");
  assert.match(text, /^    name: Migration additive-only$/m);
  assert.match(text, /ref: \$\{\{ github\.event\.pull_request\.base\.ref \}\}/);
  assert.match(text, /persist-credentials: false/);
  assert.match(text, /fetch-depth: 0/);
  assert.doesNotMatch(text, /ref: \$\{\{ github\.event\.pull_request\.head/, "never check out the PR head as the workspace");
});

test("workflow: a base branch without the wrapper fails closed, and the PR's own scripts never run", () => {
  const root = repo({
    baseScripts: SCRIPTS.filter((s) => s !== WRAPPER),
    files: {
      [mig()]: SQL.destructive,
      [WRAPPER]: "#!/usr/bin/env bash\necho PR-WRAPPER-RAN\nexit 0\n",
    },
  });
  const r = runStep(root, git(root, "rev-parse", "feature"));
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.out, /::error title=Migration additive-only::The base branch has no scripts\/ci\/check-migration-additive\.sh/);
  assert.doesNotMatch(r.out, /PR-WRAPPER-RAN/);
});

// RA-9190: a bot's edit of the PR description starts this workflow (it runs on
// `edited`), and GitHub refuses to run it for a bot: a red check on a good PR.
test("CodeRabbit keeps its summary out of the PR description", () => {
  const settings = readFileSync(join(ROOT, ".coderabbit.yaml"), "utf8");
  assert.match(settings, /^reviews:\r?\n(?:[ \t]+.*\r?\n)*?  high_level_summary_in_walkthrough: true\s*$/m);
  assert.match(settings, /^inheritance: true\b/m);
  assert.match(readFileSync(WORKFLOW, "utf8"), /types: \[[^\]]*\bedited\b/);
});
