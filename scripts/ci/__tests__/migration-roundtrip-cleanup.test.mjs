// migration-roundtrip.sh removes only the container it started, with that
// container's volume (RA-9241). `docker rm -f` keeps the unnamed volume, so
// every run left one Postgres database on disk. A fake `docker` first on PATH
// records every call, so no container is started.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const SCRIPT = "scripts/ci/migration-roundtrip.sh";
const NAME = "ra-migration-roundtrip-pg";
const ID = "c0".repeat(32);

// A small repository with one new migration, so the script reaches Docker. The
// fake npx fails, so a run with the database up stops part way.
function runWith(t, mode, { runId = ID, runExit = 0 } = {}) {
  const repo = mkdtempSync(join(tmpdir(), "roundtrip-cleanup-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(join(repo, "scripts", "ci"), { recursive: true });
  for (const file of [SCRIPT, "scripts/ci/sql_ident.py"]) copyFileSync(join(ROOT, file), join(repo, file));
  const git = (...args) => execFileSync("git", args, { cwd: repo });
  git("init", "-q");
  git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
  mkdirSync(join(repo, "prisma", "migrations", "20260101000000_new"), { recursive: true });

  const bin = join(repo, "bin");
  const log = join(repo, "calls.log");
  mkdirSync(bin);
  writeFileSync(log, "");
  const put = (name, body) => {
    writeFileSync(join(bin, name), `#!/bin/bash\n${body}`);
    chmodSync(join(bin, name), 0o755);
  };
  put(
    "docker",
    `echo "$*" >> "${log}"\ncase "$1" in\n  run) [ -n "${runId}" ] && echo "${runId}"; exit ${runExit} ;;\n  *) exit 0 ;;\nesac\n`,
  );
  put("npx", 'echo "planted migration failure" >&2\nexit 1\n');

  const run = spawnSync("bash", [SCRIPT, mode], {
    cwd: repo,
    env: { HOME: process.env.HOME, PATH: `${bin}:${process.env.PATH}`, RA_ROUNDTRIP_BASE_REF: "HEAD" },
    encoding: "utf8",
  });
  const calls = readFileSync(log, "utf8").trim().split("\n");
  assert.ok(calls.some((c) => c.startsWith("run ")), `never reached docker run:\n${run.stderr}`);
  return { run, removals: calls.filter((c) => c.startsWith("rm")) };
}

// Without -f, docker refuses to remove a running container, so another run's
// live database is never taken by name. A stopped leftover goes with its volume.
const LEFTOVER = `rm -v ${NAME}`;

for (const mode of ["apply", "rollback"]) {
  test(`${mode}: a run that stops part way removes its own container, by id, with its volume`, (t) => {
    const { run, removals } = runWith(t, mode);
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /planted migration failure/);
    assert.deepEqual(removals, [LEFTOVER, `rm -f -v ${ID}`]);
  });

  test(`${mode}: a container that was created but could not start is removed with its volume`, (t) => {
    const { run, removals } = runWith(t, mode, { runExit: 125 });
    assert.notEqual(run.status, 0);
    assert.deepEqual(removals, [LEFTOVER, `rm -f -v ${ID}`]);
  });

  test(`${mode}: when the name is taken by a live run, that container is left alone`, (t) => {
    const { run, removals } = runWith(t, mode, { runId: "", runExit: 125 });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /could not start ra-migration-roundtrip-pg/);
    assert.deepEqual(removals, [LEFTOVER]);
  });
}
