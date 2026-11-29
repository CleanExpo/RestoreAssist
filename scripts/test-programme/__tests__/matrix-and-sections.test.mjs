// Self-tests for the matrix checker and the per-section counter.
// Run: node --test scripts/test-programme/__tests__/
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { MATRIX_PATH, REPO_ROOT, checkMatrix, selfTest } from "../lib/matrix.mjs";
import { countBySection, mergeReports } from "../lib/vitest-by-section.mjs";
import { validateEndpoints } from "../lib/stress.mjs";
import { SECTIONS, TEST_TYPES, sectionOf } from "../sections.mjs";

test("matrix checker refuses every planted fault and accepts the clean cases", () => {
  assert.equal(selfTest(), 0);
});

test("the real SECTION-TEST-MATRIX.md passes the checker (every named test file still exists)", () => {
  const file = path.join(REPO_ROOT, MATRIX_PATH);
  assert.ok(existsSync(file), `${MATRIX_PATH} is missing`);
  assert.deepEqual(checkMatrix(readFileSync(file, "utf8")), []);
});

test("every section has a unique id, a name, a pattern and at least one stress endpoint", () => {
  const ids = new Set();
  for (const s of SECTIONS) {
    assert.ok(!ids.has(s.id), `duplicate ${s.id}`);
    ids.add(s.id);
    assert.ok(s.name && s.pattern instanceof RegExp, s.id);
    assert.ok(s.stress.length > 0, `${s.id} has no stress endpoint`);
    for (const e of s.stress) {
      assert.ok(["anon", "owner"].includes(e.as) && e.expect.length, `${s.id} ${e.path}`);
      // 429 is declared through rateLimit, never as an expected answer.
      assert.ok(!e.expect.includes(429), `${s.id} ${e.path}: declare rateLimit instead of expecting 429`);
      if (e.rateLimit) assert.ok(Number.isInteger(e.rateLimit.max) && e.rateLimit.max > 0 && e.rateLimit.windowS > 0, `${s.id} ${e.path} rateLimit`);
    }
  }
  assert.equal(TEST_TYPES.length, 6);
});

test("every real section's stress endpoints pass the stress runner's own endpoint check (control)", () => {
  // The CLI hands runScenario one entry per declared path; validateEndpoints is the check it runs.
  // Same fields as scripts/test-programme/stress.mjs builds, including an undefined rateLimit.
  for (const s of SECTIONS)
    validateEndpoints(s.stress.map((e) => ({ url: e.path, expect: e.expect, rateLimit: e.rateLimit, headers: { "x-forwarded-for": "198.18.0.1", ...(e.headers ?? {}) } })));
});

test("known paths land in the expected section; unknown paths are tooling", () => {
  const cases = {
    "app/portal/__tests__/x.test.tsx": "portal",
    "lib/billing/__tests__/addon-access.test.ts": "addons",
    "lib/billing/__tests__/subscription-gate.test.ts": "billing",
    "components/capacitor/__tests__/BillingGate.test.tsx": "ios-shell",
    "lib/sketch/__tests__/area.test.ts": "sketch",
    "e2e/billing/cancel-flow.spec.ts": "billing",
    "app/api/authority-forms/__tests__/a.test.ts": "compliance",
    "app/api/auth/__tests__/x.test.ts": "auth",
    "app/api/inspections/__tests__/x.test.ts": "inspections",
    "scripts/ci/__tests__/x.test.mjs": "tooling",
  };
  for (const [p, want] of Object.entries(cases)) assert.equal(sectionOf(p), want, p);
});

test("a file that is not a vitest JSON report is refused, not counted as zero tests", () => {
  assert.throws(() => mergeReports([{ numTotalTests: 3 }], "/repo"), /not a vitest JSON report/);
  assert.throws(() => mergeReports([null], "/repo"), /not a vitest JSON report/);
});

test("a re-run replaces the earlier result for the same file, and every test is counted once", () => {
  const root = "/repo";
  const first = {
    testResults: [
      { name: "/repo/lib/sketch/a.test.ts", status: "failed", assertionResults: [{ status: "failed" }, { status: "passed" }] },
      { name: "/repo/app/portal/b.test.ts", status: "passed", assertionResults: [{ status: "passed" }, { status: "skipped" }] },
      { name: "/repo/lib/broken.test.ts", status: "failed", assertionResults: [] },
    ],
  };
  const rerun = { testResults: [{ name: "/repo/lib/sketch/a.test.ts", status: "passed", assertionResults: [{ status: "passed" }, { status: "passed" }] }] };
  const rows = countBySection(mergeReports([first, rerun], root));
  assert.deepEqual(rows.get("sketch"), { files: 1, run: 2, passed: 2, failed: 0, skipped: 0 });
  assert.deepEqual(rows.get("portal"), { files: 1, run: 2, passed: 1, failed: 0, skipped: 1 });
  assert.equal(rows.get("tooling").failed, 1, "a file that failed to load counts as a failure, not as nothing");
  assert.throws(() => mergeReports([{}], root), /testResults/);
});
