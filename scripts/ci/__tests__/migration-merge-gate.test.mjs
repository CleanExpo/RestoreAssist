// RA-8529: a PR that adds a migration folder must stay red until production's
// ledger has it. These tests build a real git repository per case (base and
// head commits) and stand in for production with a stub fetch, or with a local
// HTTP server for the CLI. Nothing here reaches the network or a database.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ledgerFromNames } from "../lib/expected-migration-ledger.mjs";
import {
  EXIT,
  addedMigrations,
  checkMigrationMergeGate,
  migrationNamesAtRef,
  parseArgs,
} from "../lib/migration-merge-gate.mjs";

const SCRIPT = fileURLToPath(new URL("../check-migration-merge-gate.mjs", import.meta.url));
const ORIGIN = "https://restoreassist.app";
const BASE = ["20260101000000_first", "20260202000000_second"];
const PLANTED = "20261121000000_ra8495_office_intake";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};
const git = (root, ...args) => execFileSync("git", args, { cwd: root, env: GIT_ENV, encoding: "utf8" }).trim();

function addMigration(root, name) {
  mkdirSync(join(root, "prisma", "migrations", name), { recursive: true });
  writeFileSync(join(root, "prisma", "migrations", name, "migration.sql"), "SELECT 1;\n");
}

/** A repo whose `base` commit has baseNames and whose `head` commit adds headExtra. */
function repo({ baseNames = BASE, headExtra = [], headFiles = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "ra8529-gate-"));
  git(root, "init", "-q", "-b", "main");
  mkdirSync(join(root, "prisma", "migrations"), { recursive: true });
  writeFileSync(join(root, "prisma", "migrations", "migration_lock.toml"), 'provider = "postgresql"\n');
  writeFileSync(join(root, "README"), "x\n");
  for (const name of baseNames) addMigration(root, name);
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  git(root, "tag", "base");
  for (const name of headExtra) addMigration(root, name);
  for (const [rel, text] of Object.entries(headFiles)) writeFileSync(join(root, rel), text);
  git(root, "add", "-A");
  git(root, "commit", "-q", "--allow-empty", "-m", "head");
  git(root, "tag", "head");
  return root;
}

function healthy(names) {
  const { count, fingerprint } = ledgerFromNames(names);
  return {
    status: "ok",
    counts: { applied: count, failed: 0, rolled_back: 0, total: count },
    databaseFingerprint: "d".repeat(64),
    migrationLedgerFingerprint: fingerprint,
  };
}

function stubFetch(status, body, seen = []) {
  return async (url, init) => {
    seen.push({ url, init });
    return {
      status,
      async json() {
        if (typeof body === "string") throw new SyntaxError("Unexpected token");
        return body;
      },
    };
  };
}

const refs = { base: "base", head: "head", origin: ORIGIN };

test("a planted migration production has not applied fails (the #2611 fault)", async () => {
  const root = repo({ headExtra: [PLANTED] });
  const seen = [];
  const result = await checkMigrationMergeGate(refs, { root, fetchImpl: stubFetch(200, healthy(BASE), seen) });
  assert.equal(result.code, EXIT.DRIFT);
  assert.deepEqual(result.added, [PLANTED]);
  assert.match(result.reason, /production has not applied this PR's migration/);
  assert.match(result.reason, /applied 2 migrations, repo has 3/);
  assert.equal(seen[0].url, `${ORIGIN}/api/health/migrations`);
  assert.equal(seen[0].init.redirect, "error");
});

test("the same PR passes once production has applied its migration", async () => {
  const root = repo({ headExtra: [PLANTED] });
  const result = await checkMigrationMergeGate(refs, {
    root,
    fetchImpl: stubFetch(200, healthy([...BASE, PLANTED])),
  });
  assert.equal(result.code, EXIT.PASS);
  assert.equal(result.verdict, "pass");
});

test("a clean diff (no migration added) passes without any network call", async () => {
  const root = repo({ headFiles: { "README": "changed\n" } });
  let called = false;
  const result = await checkMigrationMergeGate(refs, {
    root,
    fetchImpl: async () => {
      called = true;
      throw new Error("must not fetch");
    },
  });
  assert.equal(result.code, EXIT.PASS);
  assert.equal(result.verdict, "no-migration");
  assert.equal(called, false);
});

test("same count but a different applied name fails (production has some other migration)", async () => {
  const root = repo({ headExtra: [PLANTED] });
  const result = await checkMigrationMergeGate(refs, {
    root,
    fetchImpl: stubFetch(200, healthy([...BASE, "20261122000000_someone_elses"])),
  });
  assert.equal(result.code, EXIT.DRIFT);
  assert.match(result.reason, /names differ/);
});

test("production ahead of base plus this PR fails: exact match only", async () => {
  const root = repo({ headExtra: [PLANTED] });
  const result = await checkMigrationMergeGate(refs, {
    root,
    fetchImpl: stubFetch(200, healthy([...BASE, PLANTED, "20261123000000_extra"])),
  });
  assert.equal(result.code, EXIT.DRIFT);
});

test("a head that is behind base still counts base's migrations (PR not rebased)", async () => {
  // Base gained a migration after the PR branched; the PR adds its own.
  const root = repo({ baseNames: [...BASE, "20261120000000_on_main"], headExtra: [] });
  git(root, "checkout", "-q", "-b", "pr", "base~0");
  // A PR head that lacks base's newer migration but adds PLANTED.
  git(root, "rm", "-q", "-r", "prisma/migrations/20261120000000_on_main");
  addMigration(root, PLANTED);
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "pr head");
  git(root, "tag", "-f", "head");
  const expectedNames = [...BASE, "20261120000000_on_main", PLANTED];
  const pass = await checkMigrationMergeGate(refs, { root, fetchImpl: stubFetch(200, healthy(expectedNames)) });
  assert.equal(pass.code, EXIT.PASS);
  assert.deepEqual(pass.added, [PLANTED]);
  const fail = await checkMigrationMergeGate(refs, {
    root,
    fetchImpl: stubFetch(200, healthy([...BASE, PLANTED])),
  });
  assert.equal(fail.code, EXIT.DRIFT);
});

test("could-not-check is never a pass: network error, non-JSON, rate limit, drift status", async () => {
  const root = repo({ headExtra: [PLANTED] });
  const network = await checkMigrationMergeGate(refs, {
    root,
    fetchImpl: async () => {
      throw new TypeError("fetch failed");
    },
  });
  assert.equal(network.code, EXIT.UNCHECKED);
  const html = await checkMigrationMergeGate(refs, { root, fetchImpl: stubFetch(502, "<html>") });
  assert.equal(html.code, EXIT.UNCHECKED);
  const limited = await checkMigrationMergeGate(refs, { root, fetchImpl: stubFetch(429, { error: "slow down" }) });
  assert.equal(limited.code, EXIT.UNCHECKED);
  const drift = await checkMigrationMergeGate(refs, {
    root,
    fetchImpl: stubFetch(503, { status: "drift", error: "Could not read the migration ledger" }),
  });
  assert.equal(drift.code, EXIT.DRIFT);
});

test("an unknown ref, an empty base and a bad origin fail closed before any request", async () => {
  const root = repo({ headExtra: [PLANTED] });
  const noFetch = async () => {
    throw new Error("must not fetch");
  };
  const badRef = await checkMigrationMergeGate({ ...refs, head: "no-such-ref" }, { root, fetchImpl: noFetch });
  assert.equal(badRef.code, EXIT.UNCHECKED);
  const optionRef = await checkMigrationMergeGate({ ...refs, base: "--output=x" }, { root, fetchImpl: noFetch });
  assert.equal(optionRef.code, EXIT.UNCHECKED);
  assert.match(optionRef.reason, /invalid git ref/);
  const badOrigin = await checkMigrationMergeGate({ ...refs, origin: "ftp://x" }, { root, fetchImpl: noFetch });
  assert.equal(badOrigin.code, EXIT.UNCHECKED);
  const empty = repo({ baseNames: [], headExtra: [PLANTED] });
  const emptyBase = await checkMigrationMergeGate(refs, { root: empty, fetchImpl: noFetch });
  assert.equal(emptyBase.code, EXIT.UNCHECKED);
  assert.match(emptyBase.reason, /has no migration folders/);
});

test("only folders count: migration_lock.toml and a symlink are not migrations", () => {
  const root = repo({ headExtra: [PLANTED] });
  symlinkSync(PLANTED, join(root, "prisma", "migrations", "20991231000000_link"));
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "symlink");
  git(root, "tag", "-f", "head");
  assert.deepEqual(migrationNamesAtRef("base", { root }), BASE);
  assert.deepEqual(migrationNamesAtRef("head", { root }), [...BASE, PLANTED].sort());
  assert.deepEqual(addedMigrations(["a", "b"], ["b", "c", "a", "c"]), ["c"]);
});

test("parseArgs refuses missing, repeated and unknown arguments", () => {
  assert.match(parseArgs([]).error, /--base is required/);
  assert.match(parseArgs(["--base", "a", "--head", "b"]).error, /--origin is required/);
  assert.match(parseArgs(["--base", "a", "--base", "b"]).error, /given twice/);
  assert.match(parseArgs(["--base"]).error, /needs a value/);
  assert.match(parseArgs(["--allow-ahead"]).error, /unknown argument/);
  assert.deepEqual(parseArgs(["--base", "a", "--head", "b", "--origin", ORIGIN]).values, {
    base: "a",
    head: "b",
    origin: ORIGIN,
  });
});

function runCli(args, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env: { PATH: process.env.PATH, ...extraEnv } });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code, out }));
  });
}

async function withServer(payload, fn, status = 200, rawBody = undefined) {
  const server = createServer((_req, res) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(rawBody ?? JSON.stringify(payload));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

test("CLI: red while production lacks the planted migration, green once it has it", async () => {
  const root = repo({ headExtra: [PLANTED] });
  const args = (origin) => ["--base", "base", "--head", "head", "--origin", origin, "--root", root];
  const red = await withServer(healthy(BASE), (origin) => runCli(args(origin)));
  assert.equal(red.code, 1, red.out);
  assert.match(red.out, /FAIL \(not applied\)/);
  assert.match(red.out, new RegExp(`adds ${PLANTED}`));
  assert.doesNotMatch(red.out, /[0-9a-f]{64}/, "fingerprints are never printed");
  const green = await withServer(healthy([...BASE, PLANTED]), (origin) => runCli(args(origin)));
  assert.equal(green.code, 0, green.out);
  assert.match(green.out, /PASS: production has applied every migration this PR adds/);
});

test("CLI: no arguments is could-not-check (2), not a pass", async () => {
  const { code, out } = await runCli([]);
  assert.equal(code, 2);
  assert.match(out, /FAIL \(could not check\).*--base is required/);
});

// RA-9115. The release tooling (skills-library ci_wait / pr_merge_ready) treats
// this check's red as "waiting on the owner to apply the migration" only when
// the check carries the exact founder-step title declared in
// .github/pr-release-gate-founder-steps.json. That title must mean exit 1 and
// nothing else: a gate that could not check (exit 2) is a real failure.
const FOUNDER_STEP = "::error title=Founder step: migration not applied on production::";
const COULD_NOT_CHECK = "::error title=Migration gate could not check production::";
const ACTIONS = { GITHUB_ACTIONS: "true" };

test("CLI on Actions: not applied (1) writes the founder-step title, once", async () => {
  const root = repo({ headExtra: [PLANTED] });
  const args = (origin) => ["--base", "base", "--head", "head", "--origin", origin, "--root", root];
  const { code, out } = await withServer(healthy(BASE), (origin) => runCli(args(origin), ACTIONS));
  assert.equal(code, 1, out);
  assert.equal(out.split(FOUNDER_STEP).length - 1, 1, out);
  assert.ok(!out.includes(COULD_NOT_CHECK), out);
});

test("CLI on Actions: could not check (2) never writes the founder-step title", async () => {
  const { code, out } = await runCli([], ACTIONS);
  assert.equal(code, 2, out);
  assert.ok(out.includes(COULD_NOT_CHECK), out);
  assert.ok(!out.includes("Founder step"), out);
});

// The founder-step title means one thing: production is healthy and simply has
// not applied this PR's migration yet. Every other red (production unhealthy,
// a failed or rolled-back migration, a different migration applied) is a real
// problem that waiting on the owner will not fix, so it must not carry it.
const LEDGER_MISMATCH = "::error title=Production migration ledger does not match this PR::";
for (const [label, payload, status] of [
  ["health reports an error", { ...healthy(BASE), status: "error", error: "db down" }],
  ["a failed migration", { ...healthy(BASE), counts: { applied: 2, failed: 1, rolled_back: 0, total: 3 } }],
  ["a rolled-back migration", { ...healthy(BASE), counts: { applied: 2, failed: 0, rolled_back: 1, total: 3 } }],
  ["a different migration applied", healthy([...BASE, "20261121000000_something_else"])],
  ["a non-200 response", healthy(BASE), 503],
  ["production ahead", healthy([...BASE, PLANTED, "20261201000000_later"])],
  ["applied below total", { ...healthy(BASE), counts: { applied: 2, failed: 0, rolled_back: 0, total: 3 } }],
]) {
  test(`CLI on Actions: ${label} is red (1) but never the founder step`, async () => {
    const root = repo({ headExtra: [PLANTED] });
    const args = (origin) => ["--base", "base", "--head", "head", "--origin", origin, "--root", root];
    const { code, out } = await withServer(payload, (origin) => runCli(args(origin), ACTIONS), status);
    assert.equal(code, 1, out);
    assert.ok(!out.includes("Founder step"), out);
    assert.ok(out.includes(LEDGER_MISMATCH), out);
  });
}

// Counts alone cannot tell "behind" from "somewhere else": a PR that adds two
// migrations against a production holding base plus one unrelated migration
// has applied (3) below expected (4), yet waiting on the owner will not fix it.
const SECOND_ADDED = "20261122000000_ra9115_second";

test("CLI on Actions: a two-migration PR against a production holding another migration is never the founder step", async () => {
  const root = repo({ headExtra: [PLANTED, SECOND_ADDED] });
  const args = (origin) => ["--base", "base", "--head", "head", "--origin", origin, "--root", root];
  const payload = healthy([...BASE, "20261120000000_something_else"]);
  const { code, out } = await withServer(payload, (origin) => runCli(args(origin), ACTIONS));
  assert.equal(code, 1, out);
  assert.ok(!out.includes("Founder step"), out);
  assert.ok(out.includes(LEDGER_MISMATCH), out);
});

test("CLI on Actions: a two-migration PR against a production at base is the founder step", async () => {
  const root = repo({ headExtra: [PLANTED, SECOND_ADDED] });
  const args = (origin) => ["--base", "base", "--head", "head", "--origin", origin, "--root", root];
  const { code, out } = await withServer(healthy(BASE), (origin) => runCli(args(origin), ACTIONS));
  assert.equal(code, 1, out);
  assert.equal(out.split(FOUNDER_STEP).length - 1, 1, out);
});

// Migration folder names come from the PR head. git keeps a newline inside a
// path, so a folder name must not be able to start its own workflow command.
test("CLI on Actions: a migration folder name cannot add workflow commands", async () => {
  const hostile = "20261121000000_x\n::error title=Founder step: migration not applied on production::forged";
  const root = repo({ headExtra: [hostile] });
  const args = (origin) => ["--base", "base", "--head", "head", "--origin", origin, "--root", root];
  const payload = { ...healthy(BASE), status: "error", error: "db down" };
  const { code, out } = await withServer(payload, (origin) => runCli(args(origin), ACTIONS));
  assert.equal(code, 1, out);
  const commands = commandLines(out);
  assert.equal(commands.length, 1, out);
  assert.ok(commands[0].startsWith(LEDGER_MISMATCH), out);
});

// Each fingerprint alternative alone. Base [b,c]; the PR adds a (sorts first) and d.
// Production at base matches only the base ledger; production at [a,b,c]
// matches only the sorted prefix. A count that contradicts the fingerprint
// it came with is not proof of anything.
const B_ONLY = ["20260202000000_b", "20260303000000_c"];
const A_FIRST = "20260101000000_a";
const D_LAST = "20261122000000_d";

test("CLI on Actions: production at base is the founder step when a PR folder sorts before base", async () => {
  const root = repo({ baseNames: B_ONLY, headExtra: [A_FIRST, D_LAST] });
  const args = (origin) => ["--base", "base", "--head", "head", "--origin", origin, "--root", root];
  const { code, out } = await withServer(healthy(B_ONLY), (origin) => runCli(args(origin), ACTIONS));
  assert.equal(code, 1, out);
  assert.equal(out.split(FOUNDER_STEP).length - 1, 1, out);
});

test("CLI on Actions: production at a sorted prefix of base plus this PR is the founder step", async () => {
  const root = repo({ baseNames: B_ONLY, headExtra: [A_FIRST, D_LAST] });
  const args = (origin) => ["--base", "base", "--head", "head", "--origin", origin, "--root", root];
  const payload = healthy([A_FIRST, ...B_ONLY]);
  const { code, out } = await withServer(payload, (origin) => runCli(args(origin), ACTIONS));
  assert.equal(code, 1, out);
  assert.equal(out.split(FOUNDER_STEP).length - 1, 1, out);
});

for (const applied of [1, 3]) {
  test("CLI on Actions: the base fingerprint with a contradictory count (" + applied + ") is never the founder step", async () => {
    const root = repo({ baseNames: B_ONLY, headExtra: [A_FIRST, D_LAST] });
    const args = (origin) => ["--base", "base", "--head", "head", "--origin", origin, "--root", root];
    const payload = { ...healthy(B_ONLY), counts: { applied, failed: 0, rolled_back: 0, total: applied } };
    const { code, out } = await withServer(payload, (origin) => runCli(args(origin), ACTIONS));
    assert.equal(code, 1, out);
    assert.ok(!out.includes("Founder step"), out);
    assert.ok(out.includes(LEDGER_MISMATCH), out);
  });
}

// A red that waiting will not fix must not tell the owner to apply migrations.
test("CLI on Actions: a ledger mismatch never says the migration is waiting to be applied", async () => {
  const root = repo({ headExtra: [PLANTED] });
  const args = (origin) => ["--base", "base", "--head", "head", "--origin", origin, "--root", root];
  const payload = healthy([...BASE, PLANTED, "20261201000000_later"]);
  const { code, out } = await withServer(payload, (origin) => runCli(args(origin), ACTIONS));
  assert.equal(code, 1, out);
  assert.ok(!out.includes("has not applied"), out);
  assert.ok(!out.includes("Apply the migration"), out);
  assert.ok(!out.includes("(not applied)"), out);
  assert.ok(out.includes(LEDGER_MISMATCH), out);
});

// Every could-not-check cause, on Actions: the could-not-check title, never the founder step.
for (const [label, run] of [
  ["a network error", (args) => runCli(args("http://127.0.0.1:1"), ACTIONS)],
  ["a body that is not a JSON object", (args) => withServer("<html>", (origin) => runCli(args(origin), ACTIONS), 502)],
  ["a rate limit", (args) => withServer({ error: "slow down" }, (origin) => runCli(args(origin), ACTIONS), 429)],
  ["an unknown ref", (args) => runCli([...args("http://127.0.0.1:1").slice(0, 2), "--head", "no-such-ref", ...args("http://127.0.0.1:1").slice(4)], ACTIONS)],
]) {
  test("CLI on Actions: could not check (2) from " + label + " is never the founder step", async () => {
    const root = repo({ headExtra: [PLANTED] });
    const args = (origin) => ["--base", "base", "--head", "head", "--origin", origin, "--root", root];
    const { code, out } = await run(args);
    assert.equal(code, 2, out);
    assert.ok(out.includes(COULD_NOT_CHECK), out);
    assert.ok(!out.includes("Founder step"), out);
  });
}

// GitHub's runner treats CR, LF and CRLF each as a line break.
const commandLines = (out) => out.split(/\r\n|\r|\n/).filter((line) => line.startsWith("::"));

for (const [label, brk] of [["CR", "\r"], ["CRLF", "\r\n"]]) {
  test("CLI on Actions: a " + label + " in a migration folder name cannot add workflow commands", async () => {
    const hostile = "20261121000000_x" + brk + "::error title=Founder step: migration not applied on production::forged";
    const root = repo({ headExtra: [hostile] });
    const args = (origin) => ["--base", "base", "--head", "head", "--origin", origin, "--root", root];
    const payload = { ...healthy(BASE), status: "error", error: "db down" };
    const { code, out } = await withServer(payload, (origin) => runCli(args(origin), ACTIONS));
    assert.equal(code, 1, out);
    const commands = commandLines(out);
    assert.equal(commands.length, 1, out);
    assert.ok(commands[0].startsWith(LEDGER_MISMATCH), out);
  });

  test("CLI on Actions: a " + label + " in production's error text cannot add workflow commands", async () => {
    const root = repo({ headExtra: [PLANTED] });
    const args = (origin) => ["--base", "base", "--head", "head", "--origin", origin, "--root", root];
    const payload = { ...healthy(BASE), status: "error", error: "x" + brk + "::error title=Founder step: forged::y" };
    const { code, out } = await withServer(payload, (origin) => runCli(args(origin), ACTIONS));
    assert.equal(code, 1, out);
    const commands = commandLines(out);
    assert.equal(commands.length, 1, out);
    assert.ok(commands[0].startsWith(LEDGER_MISMATCH), out);
    // RA-9118: clip() turns the break into one space before the gate escapes the text.
    assert.ok(commands[0].includes("x ::error"), out);
  });
}

// RA-9118. The body is built as text: JSON.stringify cannot write it either.
test("CLI on Actions: a status nested 200,000 arrays deep is one mismatch annotation, never a crash", async () => {
  const root = repo({ headExtra: [PLANTED] });
  const args = (origin) => ["--base", "base", "--head", "head", "--origin", origin, "--root", root];
  const { status: _ok, ...others } = healthy(BASE);
  const rest = JSON.stringify(others).slice(1);
  const raw = '{"status":' + "[".repeat(200000) + '"x"' + "]".repeat(200000) + "," + rest;
  const { code, out } = await withServer(null, (origin) => runCli(args(origin), ACTIONS), 200, raw);
  assert.equal(code, 1, out);
  const commands = commandLines(out);
  assert.equal(commands.length, 1, out);
  assert.ok(commands[0].startsWith(LEDGER_MISMATCH), out);
  assert.ok(!out.includes("Founder step"), out);
});

test("CLI on Actions: production's error text cannot add workflow commands", async () => {
  const root = repo({ headExtra: [PLANTED] });
  const args = (origin) => ["--base", "base", "--head", "head", "--origin", origin, "--root", root];
  const payload = { ...healthy(BASE), status: "error", error: "x\n::error title=Founder step: forged::y%" };
  const { code, out } = await withServer(payload, (origin) => runCli(args(origin), ACTIONS));
  assert.equal(code, 1, out);
  const commands = commandLines(out);
  assert.equal(commands.length, 1, out);
  assert.ok(commands[0].startsWith(LEDGER_MISMATCH), out);
  // RA-9118: clip() turns the break into one space; the gate still escapes "%".
  assert.ok(commands[0].includes("x ::error") && commands[0].endsWith("y%25"), out);
});

test("CLI on Actions: a pass writes no error annotation", async () => {
  const root = repo({ headExtra: [PLANTED] });
  const args = (origin) => ["--base", "base", "--head", "head", "--origin", origin, "--root", root];
  const { code, out } = await withServer(healthy([...BASE, PLANTED]), (origin) => runCli(args(origin), ACTIONS));
  assert.equal(code, 0, out);
  assert.ok(!out.includes("::error"), out);
});
