import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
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
 * Smoke tests in files that can skip, but which do run on production.
 * Add one here only after checking that nothing skips it there.
 */
const RUNS_ON_PRODUCTION = ["/signup renders the create-account form (public)"];

/**
 * True when a spec, or local code it imports, mentions skip or fixme anywhere.
 *
 * It deliberately does not work out which tests a skip reaches. Loops, setup hooks and
 * helpers all decide that differently, so every test in such a file has to be classified.
 */
function canSkip(file, seen = new Set()) {
  if (seen.has(file)) return false;
  seen.add(file);
  const source = readFileSync(file, "utf8");
  if (/skip|fixme/i.test(source)) return true;
  return [
    ...source.matchAll(
      /(?:from|import|require)\s*\(?\s*["']((?:\.|@\/)[^"']+)["']/g,
    ),
  ].some(([, specifier]) => {
    const target = path.resolve(path.dirname(file), specifier);
    const found = [target, `${target}.ts`, `${target}/index.ts`].find(
      (candidate) => statSync(candidate, { throwIfNoEntry: false })?.isFile(),
    );
    // Code not found this way, such as an "@/" import, is assumed able to skip.
    return !found || canSkip(found, seen);
  });
}

/**
 * Smoke tests that may skip on production and that nobody has declared.
 *
 * @param {object} report Playwright's JSON listing, collected with the test helpers off.
 * @param {Record<string,string>} declared title -> reason.
 * @param {string[]} runs titles known to run on production.
 * @param {(file: string) => boolean} fileCanSkip
 */
function unclassifiedSmokeTests(report, declared, runs, fileCanSkip) {
  const titles = [];
  const walk = (suite) => {
    for (const spec of suite.specs ?? []) {
      if (Object.hasOwn(declared, spec.title)) continue;
      // Playwright already knows about skips decided while the file loads.
      const skips = spec.tests.some((t) => t.expectedStatus === "skipped");
      if (skips || (fileCanSkip(spec.file) && !runs.includes(spec.title))) {
        titles.push(spec.title);
      }
    }
    for (const child of suite.suites ?? []) walk(child);
  };
  for (const suite of report.suites) walk(suite);
  return titles;
}

test("canSkip follows local imports and treats unreadable code as able to skip", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "smoke-can-skip-"));
  try {
    const write = (name, source) => {
      writeFileSync(path.join(dir, name), source);
      return path.join(dir, name);
    };
    write("plain-helper.ts", 'import "./plain.spec";');
    write("sign-in-helper.ts", "test.skip(!ok);");
    const plain = write("plain.spec.ts", 'import { a } from "./plain-helper";');
    const hook = write(
      "hook.spec.ts",
      "test.beforeEach(() => { test.skip(true); });",
    );
    const fixme = write("fixme.spec.ts", "test.fixme('later', () => {});");
    const helper = write(
      "helper.spec.ts",
      'import {\n  a,\n} from "./sign-in-helper";',
    );
    const missing = write("missing.spec.ts", "import './not-there';");
    const alias = write("alias.spec.ts", 'import { a } from "@/lib/a";');

    assert.equal(canSkip(plain), false);
    for (const file of [hook, fixme, helper, missing, alias]) {
      assert.equal(canSkip(file), true, path.basename(file));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a smoke test that may skip is reported until it is declared or known to run", () => {
  const spec = (title, file, expectedStatus = "passed") => ({
    title,
    file,
    tests: [{ expectedStatus }],
  });
  const listing = {
    suites: [
      {
        specs: [
          spec("public page", "plain"),
          spec("undeclared", "skips"),
          spec("declared", "skips", "skipped"),
          spec("known to run", "skips"),
        ],
        suites: [
          {
            specs: [
              spec("wrongly called running", "skips", "skipped"),
              spec("skipped while loading", "plain", "skipped"),
            ],
          },
        ],
      },
    ],
  };
  assert.deepEqual(
    unclassifiedSmokeTests(
      listing,
      { declared: "reason" },
      ["known to run", "wrongly called running"],
      (file) => file === "skips",
    ),
    ["undeclared", "wrongly called running", "skipped while loading"],
  );
});

test("every smoke test that may skip on production is declared for it", () => {
  // RA-9377: production smoke runs only after merge, so an undeclared skip used to be
  // found there, as a red run on main. This finds it in the pull request instead.
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const env = {
    ...process.env,
    CI: "true",
    PLAYWRIGHT_BASE_URL: "https://restoreassist.app",
  };
  // Production smoke has none of these, and the JSON listing must go to stdout.
  for (const name of [
    "ALLOW_TEST_HELPERS",
    "E2E_USER_EMAIL",
    "E2E_USER_PASSWORD",
    "PLAYWRIGHT_JSON_OUTPUT_NAME",
  ]) {
    delete env[name];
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
    { cwd: root, env, encoding: "utf8", timeout: 120_000 },
  );
  assert.equal(listed.status, 0, `${listed.stdout}${listed.stderr}`);
  const report = JSON.parse(listed.stdout);
  assert.ok(report.suites.length > 0, "Playwright listed no smoke test");

  const { production } = JSON.parse(
    readFileSync(
      new URL("../smoke-skip-manifest.json", import.meta.url),
      "utf8",
    ),
  );
  assert.deepEqual(
    unclassifiedSmokeTests(report, production, RUNS_ON_PRODUCTION, (file) =>
      canSkip(path.join(report.config.rootDir, file)),
    ),
    [],
    "Skips on production: declare it, with a reason, under `production` in " +
      "scripts/ci/smoke-skip-manifest.json. Runs there: add it to RUNS_ON_PRODUCTION.",
  );
});
