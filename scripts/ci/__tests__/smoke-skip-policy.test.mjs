import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  assessSkips,
  collectSkipped,
  smokeCoverageExitCode,
} from "../smoke-skip-policy.mjs";

/** Minimal shape of Playwright's JSON reporter output. */
function report(specs) {
  return {
    suites: [
      {
        title: "root",
        specs: [],
        suites: [
          {
            title: "inner",
            specs: specs.map(([title, status]) => ({
              title,
              file: "e2e/example.spec.ts",
              tests: [{ status, results: [{ status }] }],
            })),
          },
        ],
      },
    ],
  };
}

test("collectSkipped finds skipped specs at any nesting depth", () => {
  const skipped = collectSkipped(
    report([
      ["public signup renders", "expected"],
      ["authed inspections/new", "skipped"],
      ["authed reports/new", "skipped"],
    ]),
  );
  assert.deepEqual(
    skipped.map((s) => s.title),
    ["authed inspections/new", "authed reports/new"],
  );
});

test("collectSkipped returns nothing when every spec ran", () => {
  const skipped = collectSkipped(report([["public signup renders", "expected"]]));
  assert.deepEqual(skipped, []);
});

test("an UNDECLARED skip is drift — the run proved less than it claims", () => {
  const { undeclared, declared } = assessSkips(
    report([["authed reports/new", "skipped"]]),
    {},
  );
  assert.equal(undeclared.length, 1);
  assert.equal(declared.length, 0);
});

test("a DECLARED skip is accounted for, not silently green", () => {
  const declaredSkips = {
    "authed reports/new": "RA-6792: needs a seeded prod trial account",
  };
  const { undeclared, declared } = assessSkips(
    report([["authed reports/new", "skipped"]]),
    declaredSkips,
  );
  assert.equal(undeclared.length, 0);
  assert.equal(declared.length, 1);
  assert.match(declared[0].reason, /seeded prod trial account/);
});

test("declaring a skip that did not happen is also drift", () => {
  // A declaration that no longer corresponds to a real skip is a stale
  // exemption, and a stale exemption is how a suite quietly stops being run.
  const { staleDeclarations } = assessSkips(report([["a", "expected"]]), {
    "a spec that no longer skips": "reason",
  });
  assert.deepEqual(staleDeclarations, ["a spec that no longer skips"]);
});

test("the exit code fails on an undeclared skip even when Playwright exited 0", () => {
  // THE DEFECT THIS FILE EXISTS FOR. Playwright exits 0 when every test is
  // skipped, so the runner reported success over a run that exercised nothing.
  assert.equal(
    smokeCoverageExitCode({ flowStatus: 0, undeclaredCount: 2, staleCount: 0 }),
    1,
  );
});

test("the exit code stays 0 when the only skips were declared", () => {
  assert.equal(
    smokeCoverageExitCode({ flowStatus: 0, undeclaredCount: 0, staleCount: 0 }),
    0,
  );
});

test("a stale declaration fails the run too", () => {
  assert.equal(
    smokeCoverageExitCode({ flowStatus: 0, undeclaredCount: 0, staleCount: 1 }),
    1,
  );
});

test("a real Playwright failure is never masked by clean coverage", () => {
  assert.equal(
    smokeCoverageExitCode({ flowStatus: 1, undeclaredCount: 0, staleCount: 0 }),
    1,
  );
});

test("a signal-terminated Playwright run is a failure, not a 0", () => {
  assert.equal(
    smokeCoverageExitCode({
      flowStatus: null,
      undeclaredCount: 0,
      staleCount: 0,
    }),
    1,
  );
});

test("an unreadable report is UNPROVEN, never a pass", () => {
  // Absence of evidence about coverage is not evidence of coverage.
  assert.throws(() => collectSkipped(null), /report/i);
  assert.throws(() => collectSkipped({}), /report/i);
});

/**
 * Compare the production smoke tests Playwright lists with the recorded decisions.
 * Every test needs exactly one: declared under `production`, or named in `production_runs`.
 *
 * It does not guess which tests might skip. Two attempts at that were each missed by some
 * ordinary way of writing a test (RA-9377), so a new smoke test needs a decision instead.
 *
 * Limit: a test named in `production_runs` that skips only once it is running, or gains
 * such a skip later, is still found by the production run and not here.
 *
 * @param {object} listing Playwright's JSON listing, collected with the test helpers off.
 * @param {{production: Record<string,string>, production_runs: string[]}} manifest
 * @returns {string[]} one line per problem.
 */
function smokeDecisionProblems(listing, manifest) {
  const tests = [];
  const walk = (suite, parents) => {
    const groups = [...parents, suite.title];
    for (const spec of suite.specs ?? []) {
      tests.push({
        // The top group is the file Playwright loaded.
        id: [...groups, spec.title].join(" > "),
        title: spec.title,
        // Playwright already knows about a skip decided while the file loads.
        skipped: spec.tests.some((t) => t.expectedStatus === "skipped"),
      });
    }
    for (const child of suite.suites ?? []) walk(child, groups);
  };
  for (const suite of listing.suites) walk(suite, []);

  const { production: declared, production_runs: runs } = manifest;
  const problems = [];
  for (const { id, title, skipped } of tests) {
    const isDeclared = Object.hasOwn(declared, title);
    if (isDeclared && runs.includes(id)) {
      problems.push(`both declared and named as running: ${id}`);
    } else if (!isDeclared && skipped) {
      problems.push(`skips on production, not declared: ${id}`);
    } else if (!isDeclared && !runs.includes(id)) {
      problems.push(`no decision recorded: ${id}`);
    }
  }
  for (const [title, reason] of Object.entries(declared)) {
    // The runner matches on the title alone, so a shared title would excuse both tests.
    const matches = tests.filter((t) => t.title === title).length;
    if (matches !== 1) {
      problems.push(`declared title matches ${matches} tests: ${title}`);
    }
    if (typeof reason !== "string" || !reason.trim()) {
      problems.push(`declared without a reason: ${title}`);
    }
  }
  for (const id of runs) {
    const matches = tests.filter((t) => t.id === id).length;
    if (matches !== 1) {
      problems.push(`named as running, matches ${matches} tests: ${id}`);
    }
  }
  return problems;
}

test("smokeDecisionProblems accepts exactly one decision per smoke test", () => {
  const spec = (title, expectedStatus = "passed") => ({
    title,
    tests: [{ expectedStatus }],
  });
  const listing = (...specs) => ({
    suites: [
      {
        title: "a.spec.ts",
        specs: [spec("public")],
        suites: [{ title: "group", specs: [spec("gap", "skipped"), ...specs] }],
      },
    ],
  });
  const manifest = (production, ...extraRuns) => ({
    production: { gap: "reason", ...production },
    production_runs: ["a.spec.ts > public", ...extraRuns],
  });
  const problems = smokeDecisionProblems;

  assert.deepEqual(problems(listing(), manifest()), []);
  // A gap decided only while the test runs is declared the same way.
  assert.deepEqual(
    problems(listing(spec("late")), manifest({ late: "r" })),
    [],
  );

  assert.deepEqual(problems(listing(spec("new")), manifest()), [
    "no decision recorded: a.spec.ts > group > new",
  ]);
  assert.deepEqual(
    problems(
      listing(spec("new", "skipped")),
      manifest({}, "a.spec.ts > group > new"),
    ),
    ["skips on production, not declared: a.spec.ts > group > new"],
  );
  // The same title in another group does not inherit a decision.
  assert.deepEqual(problems(listing(spec("public")), manifest()), [
    "no decision recorded: a.spec.ts > group > public",
  ]);
  assert.deepEqual(problems(listing(spec("gap", "skipped")), manifest()), [
    "declared title matches 2 tests: gap",
  ]);
  assert.deepEqual(problems(listing(), manifest({ gone: "r" }, "gone too")), [
    "declared title matches 0 tests: gone",
    "named as running, matches 0 tests: gone too",
  ]);
  assert.deepEqual(
    problems(
      listing(spec("new"), spec("new")),
      manifest({}, "a.spec.ts > group > new"),
    ),
    ["named as running, matches 2 tests: a.spec.ts > group > new"],
  );
  assert.deepEqual(
    problems(listing(), manifest({}, "a.spec.ts > group > gap")),
    ["both declared and named as running: a.spec.ts > group > gap"],
  );
  for (const reason of ["", "  ", null]) {
    assert.deepEqual(problems(listing(), manifest({ gap: reason })), [
      "declared without a reason: gap",
    ]);
  }
});

test("every production smoke test has a recorded decision", () => {
  // RA-9377: production smoke runs only after merge, so an undeclared skip used to be
  // found there, as a red run on main. This asks the question in the pull request.
  const env = {
    ...process.env,
    CI: "true",
    PLAYWRIGHT_BASE_URL: "https://restoreassist.app",
  };
  for (const name of Object.keys(env)) {
    // Production smoke has no helper or login, and the listing must go to stdout.
    if (
      /^(ALLOW_TEST_HELPERS|E2E_USER_.*|PLAYWRIGHT_JSON_OUTPUT_.*)$/.test(name)
    ) {
      delete env[name];
    }
  }
  // `--list` loads the specs and prints them. It opens no browser and no connection.
  const listed = spawnSync(
    process.execPath,
    [
      createRequire(import.meta.url).resolve("@playwright/test/cli"),
      "test",
      "-c",
      "config/playwright.config.ts",
      "--grep",
      "@smoke",
      "--project=chromium",
      "--no-deps",
      "--list",
      "--reporter=json",
    ],
    {
      cwd: fileURLToPath(new URL("../../../", import.meta.url)),
      env,
      encoding: "utf8",
      timeout: 120_000,
    },
  );
  assert.equal(listed.status, 0, `${listed.stdout}${listed.stderr}`);

  const manifest = JSON.parse(
    readFileSync(
      new URL("../smoke-skip-manifest.json", import.meta.url),
      "utf8",
    ),
  );
  assert.deepEqual(
    smokeDecisionProblems(JSON.parse(listed.stdout), manifest),
    [],
    "Fix scripts/ci/smoke-skip-manifest.json. Cannot run on production: add the title, " +
      "with a reason, to `production`. Runs there: add it to `production_runs`.",
  );
});
