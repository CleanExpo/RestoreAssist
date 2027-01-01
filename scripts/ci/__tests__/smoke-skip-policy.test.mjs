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
 * Compare the production smoke tests Playwright lists with `production_tests`, which
 * records one decision for each: "runs", or "gap" with its reason under `production`.
 *
 * It does not guess which tests might skip. Two attempts at that were each missed by some
 * ordinary way of writing a test (RA-9377), so a new or moved test needs a decision instead.
 *
 * Limit: a test recorded as "runs" that skips only once it is running, or gains such a
 * skip later, is still found by the production run and not here.
 *
 * @param {object} listing Playwright's JSON listing, collected with the test helpers off.
 * @param {{production: Record<string,string>, production_tests: Record<string,string>}} manifest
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

  const { production: reasons, production_tests: decisions } = manifest;
  const problems = [];
  for (const { id, title, skipped } of tests) {
    const decision = Object.hasOwn(decisions, id) ? decisions[id] : undefined;
    const reason = Object.hasOwn(reasons, title) ? reasons[title] : undefined;
    if (decision === undefined) {
      problems.push(`no decision recorded: ${id}`);
    } else if (decision !== "runs" && decision !== "gap") {
      problems.push(`decision is not "runs" or "gap": ${id}`);
    } else if (decision === "runs" && skipped) {
      problems.push(`recorded as running, skips on production: ${id}`);
    } else if (decision === "runs" && reason !== undefined) {
      problems.push(`recorded as running, but has a gap reason: ${id}`);
    } else if (
      decision === "gap" &&
      (typeof reason !== "string" || !reason.trim())
    ) {
      problems.push(`gap without a reason: ${id}`);
    }
  }
  const ids = tests.map((t) => t.id);
  for (const id of Object.keys(decisions)) {
    const matches = ids.filter((listed) => listed === id).length;
    if (matches !== 1) problems.push(`matches ${matches} tests: ${id}`);
  }
  for (const title of Object.keys(reasons)) {
    // The runner matches on the title alone, so a shared title would excuse both tests.
    const matches = tests.filter((t) => t.title === title).length;
    if (matches !== 1) {
      problems.push(`gap reason matches ${matches} tests: ${title}`);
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
  const manifest = (reasons, decisions) => ({
    production: { gap: "reason", ...reasons },
    production_tests: {
      "a.spec.ts > public": "runs",
      "a.spec.ts > group > gap": "gap",
      ...decisions,
    },
  });
  const expect = (specs, [reasons, decisions], problems) =>
    assert.deepEqual(
      smokeDecisionProblems(listing(...specs), manifest(reasons, decisions)),
      problems,
    );
  const id = "a.spec.ts > group > new";

  expect([], [], []);
  expect([spec("new")], [{}, { [id]: "runs" }], []);
  // A gap decided only while the test runs is recorded the same way.
  expect([spec("new")], [{ new: "r" }, { [id]: "gap" }], []);

  expect([spec("new")], [], [`no decision recorded: ${id}`]);
  expect(
    [spec("new")],
    [{}, { [id]: "maybe" }],
    [`decision is not "runs" or "gap": ${id}`],
  );
  expect(
    [spec("new", "skipped")],
    [{}, { [id]: "runs" }],
    [`recorded as running, skips on production: ${id}`],
  );
  expect(
    [spec("new")],
    [{ new: "r" }, { [id]: "runs" }],
    [`recorded as running, but has a gap reason: ${id}`],
  );
  for (const reasons of [{}, { new: "" }, { new: "  " }, { new: null }]) {
    expect(
      [spec("new")],
      [reasons, { [id]: "gap" }],
      [`gap without a reason: ${id}`],
    );
  }
  // A test moved to another group does not keep its decision, whether gap or not.
  expect(
    [spec("new")],
    [{ new: "r" }, { "a.spec.ts > old > new": "gap" }],
    [`no decision recorded: ${id}`, "matches 0 tests: a.spec.ts > old > new"],
  );
  expect(
    [spec("new"), spec("new")],
    [{}, { [id]: "runs" }],
    [`matches 2 tests: ${id}`],
  );
  // The runner would excuse both of these for one reason.
  expect(
    [spec("public")],
    [
      { public: "r" },
      { "a.spec.ts > public": "gap", "a.spec.ts > group > public": "gap" },
    ],
    ["gap reason matches 2 tests: public"],
  );
  expect([], [{ gone: "r" }], ["gap reason matches 0 tests: gone"]);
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
    "Record each test in `production_tests` in scripts/ci/smoke-skip-manifest.json: " +
      '"runs", or "gap" with the reason under its title in `production`.',
  );
});
