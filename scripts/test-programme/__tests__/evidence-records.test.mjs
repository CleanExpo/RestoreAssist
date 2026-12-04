// RA-8691: no checker in scripts/test-programme may report a pass without evidence.
// This file covers the per-section counter, the matrix checker and the walkthrough
// address checker; the stress runner is in evidence-stress.test.mjs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { REPO_ROOT, checkMatrix } from "../lib/matrix.mjs";
import { readReal, scan } from "../lib/walkthrough-addresses.mjs";
import { SECTIONS, TEST_TYPES } from "../sections.mjs";

const scratch = mkdtempSync(path.join(tmpdir(), "ra8691-records-"));
// Cited paths are repository-relative, so the matrix fixtures live inside the repository.
const fixtures = mkdtempSync(path.join(REPO_ROOT, "ra8691-matrix-"));
after(() => {
  rmSync(scratch, { recursive: true, force: true });
  rmSync(fixtures, { recursive: true, force: true });
});

// ---- per-section counter ------------------------------------------------------------

const COUNTER = fileURLToPath(new URL("../vitest-by-section.mjs", import.meta.url));
const FILE = path.join(REPO_ROOT, "lib/sketch/__tests__/x.test.ts");
const one = (status, name = "x works") => ({ status, fullName: name, title: name });
const entry = (status, assertionResults) => ({ name: FILE, status, assertionResults });
const report = (success, ...testResults) => ({ success, testResults });
const passing = report(true, entry("passed", [one("passed")]));
const failing = report(false, entry("failed", [one("failed")]));
const otherPassed = report(true, entry("passed", [one("passed", "another")]));

let reportNo = 0;
function count(...reports) {
  const files = reports.map((r) => {
    const file = path.join(scratch, `report-${reportNo++}.json`);
    writeFileSync(file, JSON.stringify(r));
    return file;
  });
  const out = spawnSync(process.execPath, [COUNTER, ...files, "--json"], { encoding: "utf8" });
  return { code: out.status, err: out.stderr, rows: out.stdout ? JSON.parse(out.stdout) : null };
}

test("counter: a clean run exits 0 (control)", () => {
  const r = count(passing);
  assert.equal(r.code, 0, r.err);
});

test("counter: a failure cleared by a re-run in which that test passed exits 0 (control)", () => {
  const r = count(failing, passing);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.rows.sketch, { files: 1, run: 1, passed: 1, failed: 0, skipped: 0 });
});

for (const [name, reports, why] of [
  ["an empty report", [report(true)], /no test passed/],
  ["a failed test", [failing], /1 failed/],
  ["nothing but skipped tests", [report(true, entry("passed", [one("skipped")]))], /no test passed/],
  ["a suite failure beside passed tests", [report(false, entry("failed", [one("passed")]))], /1 failed/],
  ["a report that says it failed and names nothing", [report(false, entry("passed", [one("passed")]))], /says it failed/],
  ["a re-run that skipped the failed test", [failing, report(true, entry("passed", [one("skipped"), one("passed", "another")]))], /1 failed/],
  ["a re-run that did not list the failed test", [failing, report(true, entry("passed", [])), otherPassed], /1 failed/],
  ["a second entry for the same file", [report(false, entry("failed", [one("failed")]), entry("passed", [one("passed", "another")]))], /1 failed/],
]) {
  test(`counter: ${name} is not a pass`, () => {
    const r = count(...reports);
    assert.equal(r.code, 1, `${name}: ${r.err}`);
    assert.match(r.err, why);
  });
}

test("counter: two tests that share a name are both counted", () => {
  const r = count(report(false, entry("failed", [one("failed"), one("passed")])));
  assert.deepEqual(r.rows.sketch, { files: 1, run: 2, passed: 1, failed: 1, skipped: 0 });
});

// ---- matrix checker -----------------------------------------------------------------

const t = path.basename(fixtures);
const REAL_TEST = 'import { it } from "vitest";\nit("works", () => {});\n';
const put = (name, body) => {
  writeFileSync(path.join(fixtures, name), body);
  return `${t}/${name}`;
};
const realTest = put("real.test.ts", REAL_TEST);
const tick = (cited) => `\`${cited}\``;

function matrixText({ cell = tick(realTest), results } = {}) {
  const head = `| Section | ${TEST_TYPES.join(" | ")} |\n|---|${TEST_TYPES.map(() => "---").join("|")}|`;
  const body = SECTIONS.map((s) => `| \`${s.id}\` | ${TEST_TYPES.map(() => cell).join(" | ")} |`);
  const rhead = "| Section | Type | Run | Passed | Failed | Skipped | Source |\n|---|---|---|---|---|---|---|";
  const rows = results ?? SECTIONS.map((s) => `| \`${s.id}\` | capability | 1 | 1 | 0 | 0 | log |`);
  return `<!-- matrix:start -->\n${head}\n${body.join("\n")}\n<!-- matrix:end -->\n<!-- results:start -->\n${rhead}\n${rows.join("\n")}\n<!-- results:end -->\n`;
}
const problems = (options) => checkMatrix(matrixText(options));

test("matrix: a real test inside the repository is accepted (control)", () => {
  assert.deepEqual(problems(), []);
});

test("matrix: every ordinary way of declaring a test is accepted (control)", () => {
  for (const body of [
    'test("a", async ({ page }) => {});',
    'test.describe("g", () => { test("a", { tag: "@x" }, async () => {}); });',
    'it.each([1, 2])("n %s", (n) => {});',
    'it.each`\n a \n ${1}\n`("n $a", ({ a }) => {});',
    'describe.concurrent("g", () => { for (const n of [1]) it.concurrent(`n ${n}`, async function () {}); });',
    'const body = () => {};\nit.only("a", body);',
    'it.skipIf(process.env.X)("a", () => {});',
  ]) {
    const cited = put("form.test.ts", body);
    assert.deepEqual(problems({ cell: tick(cited) }), [], body);
  }
});

for (const [name, body] of [
  ["an empty file", ""],
  ["a test in a comment", '// it("a", () => {});\n/* test("b", () => {}) */\n'],
  ["a test in a string", "const s = 'it(\"a\", () => {})';\n"],
  ["only skipped and todo tests", 'it.skip("a", () => {});\ntest.todo("b");\ntest.fixme("c", async () => {});\n'],
  ["tests inside a skipped group", 'describe.skip("g", () => { it("a", () => {}); });\ntest.describe.skip("h", () => { test("b", async () => {}); });\nxdescribe("i", () => { it("c", () => {}); });\n'],
  ["a title with no body", 'it("later");\n'],
  ["a conditional skip inside no test", 'test.skip(({ browserName }) => browserName !== "x", "why");\n'],
  ["hooks and groups only", 'describe("g", () => { beforeEach(() => {}); });\n'],
]) {
  test(`matrix: ${name} is not evidence`, () => {
    const cited = put("idle.test.ts", body);
    assert.match(problems({ cell: tick(cited) }).join("\n"), /no active test/);
  });
}

test("matrix: a path outside the repository is refused however it is written", () => {
  const outside = path.join(scratch, "outside.test.ts");
  writeFileSync(outside, REAL_TEST);
  symlinkSync(outside, path.join(fixtures, "link.test.ts"));
  const climbing = path.relative(REPO_ROOT, outside);
  assert.ok(climbing.startsWith(".."), "control: the file really is outside");
  for (const cited of [climbing, outside, `${t}/../${realTest}`, `${t}\\real.test.ts`, `${t}/link.test.ts`]) {
    assert.notDeepEqual(problems({ cell: tick(cited) }), [], cited);
  }
  mkdirSync(path.join(fixtures, "dir.test.ts"));
  assert.match(problems({ cell: tick(`${t}/dir.test.ts`) }).join("\n"), /not a file/);
});

test("matrix: every backticked path in a cell is judged, not only the readable ones", () => {
  for (const extra of ["no/such thing", "no/missing.test.tsxx", "no/missing"]) {
    assert.notDeepEqual(problems({ cell: `${tick(realTest)} ${tick(extra)}` }), [], extra);
  }
});

test("matrix: a results table cannot pass on blanks, strangers or rows where nothing ran", () => {
  const good = SECTIONS.map((s) => `| \`${s.id}\` | capability | 1 | 1 | 0 | 0 | log |`);
  const first = SECTIONS[0].id;
  for (const [why, row] of [
    [/non-numeric counts/, `| \`${first}\` | stress | 1 | 1 |  | 0 | log |`],
    [/non-numeric counts/, `| \`${first}\` | stress | 1 | 1 | 0x0 | 0 | log |`],
    [/without a backticked section id/, "| sketch | stress | 1 | 1 | 0 | 0 | log |"],
    [/not a known section/, "| `nope` | stress | 1 | 1 | 0 | 0 | log |"],
  ]) {
    assert.match(problems({ results: [...good, row] }).join("\n"), why, row);
  }
  const onlySkipped = [`| \`${first}\` | capability | 4 | 0 | 0 | 4 | log |`, ...good.slice(1)];
  assert.match(problems({ results: onlySkipped }).join("\n"), /no results row in which a test ran/);
  // Controls: a skipped row beside an executed one is a record, and the counter's tooling row is known.
  assert.deepEqual(problems({ results: [...good, `| \`${first}\` | stress | 1 | 0 | 0 | 1 | UNPROVEN |`, "| `tooling` | capability | 2 | 2 | 0 | 0 | log |"] }), []);
});

// ---- walkthrough address checker ----------------------------------------------------

const RECORDER = "e2e/walkthrough/recorder.ts";

test("walkthrough: a capitalised reserved domain is still reserved", () => {
  const files = readReal();
  for (const planted of ['const e = "a@Example.COM";', 'const e = "a@acme.TEST";', 'const e = "a@Foo.Invalid";']) {
    const found = scan({ ...files, [RECORDER]: `${files[RECORDER]}\n${planted}\n` });
    assert.ok(found.some((f) => f.kind === "reserved-domain"), planted);
  }
});

test("walkthrough: a spec added to the folder is checked without being listed", () => {
  const copy = path.join(scratch, "walk");
  cpSync(path.join(REPO_ROOT, "e2e/walkthrough"), path.join(copy, "e2e/walkthrough"), { recursive: true });
  assert.deepEqual(scan(readReal(copy)), [], "control: the copy is clean");
  writeFileSync(path.join(copy, "e2e/walkthrough/extra.spec.ts"), 'const e = "a@example.com";\n');
  const found = scan(readReal(copy));
  assert.ok(found.some((f) => f.file === "e2e/walkthrough/extra.spec.ts" && f.kind === "reserved-domain"), JSON.stringify(found));
});
