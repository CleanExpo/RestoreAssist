import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
 * Turn the production smoke tests Playwright lists into the record the manifest must hold:
 * file, then each group, then title, ending in "runs", or "gap" when `production` gives
 * the title a reason.
 *
 * It does not guess which tests might skip. Two attempts at that were each missed by some
 * ordinary way of writing a test (RA-9377), so the whole record is compared instead and a
 * new, moved or renamed test fails until someone records it.
 *
 * Limit: a skip decided only while a test runs, or only under a setting that the listing
 * below does not set (a manual run, a job name), is still found by the production run and
 * not here.
 *
 * @param {object} listing Playwright's JSON listing, collected with production's settings.
 * @param {Record<string,string>} reasons the manifest's `production` section.
 * @returns {{record: object, problems: string[]}}
 */
function smokeRecord(listing, reasons) {
  const problems = [];
  const titles = [];
  const named = (entries) => {
    const names = entries.map(([name]) => name);
    for (const name of new Set(names)) {
      if (names.indexOf(name) !== names.lastIndexOf(name)) {
        problems.push(`name used twice in one place: ${name}`);
      }
    }
    return Object.fromEntries(entries);
  };
  const walk = (suite) =>
    named([
      ...(suite.specs ?? []).map(({ title, tests }) => {
        titles.push(title);
        const declared = Object.hasOwn(reasons, title);
        // Playwright already knows about a skip decided while the file loads.
        const runs =
          tests.length === 1 &&
          ["passed", "failed"].includes(tests[0].expectedStatus);
        if (!runs && !declared) problems.push(`no gap reason: ${title}`);
        return [title, declared ? "gap" : "runs"];
      }),
      ...(suite.suites ?? []).map((group) => [group.title, walk(group)]),
    ]);
  const record = named(listing.suites.map((file) => [file.file, walk(file)]));

  for (const [title, reason] of Object.entries(reasons)) {
    if (typeof reason !== "string" || !reason.trim()) {
      problems.push(`blank gap reason: ${title}`);
    }
    // The runner matches on the title alone, so a shared title would excuse both tests.
    const matches = titles.filter((listed) => listed === title).length;
    if (matches !== 1) {
      problems.push(`gap reason matches ${matches} tests: ${title}`);
    }
  }
  return { record, problems };
}

test("smokeRecord keeps every file, group and title apart", () => {
  const spec = (title, ...statuses) => ({
    title,
    tests: statuses.map((expectedStatus) => ({ expectedStatus })),
  });
  const check = (specs, reasons, added, problems) =>
    assert.deepEqual(
      smokeRecord(
        {
          suites: [
            {
              title: "sub\\a.spec.ts",
              file: "sub/a.spec.ts",
              specs: [spec("public", "passed")],
              suites: [
                {
                  title: "group",
                  specs: [spec("old gap", "skipped"), ...specs],
                },
              ],
            },
          ],
        },
        { "old gap": "reason", ...reasons },
      ),
      {
        record: {
          "sub/a.spec.ts": {
            public: "runs",
            group: { "old gap": "gap", ...added },
          },
        },
        problems,
      },
    );

  check([], {}, {}, []);
  check([spec("new", "passed")], {}, { new: "runs" }, []);
  check([spec("new", "failed")], {}, { new: "runs" }, []);
  // A gap decided only while the test runs is declared the same way.
  check([spec("new", "passed")], { new: "r" }, { new: "gap" }, []);

  // Anything but one test that is expected to run needs a reason.
  for (const statuses of [["skipped"], [], [undefined], ["passed", "passed"]]) {
    check([spec("new", ...statuses)], {}, { new: "runs" }, [
      "no gap reason: new",
    ]);
  }
  for (const reason of ["", "  ", null]) {
    check([spec("new", "skipped")], { new: reason }, { new: "gap" }, [
      "blank gap reason: new",
    ]);
  }
  check([spec("new", "passed"), spec("new", "passed")], {}, { new: "runs" }, [
    "name used twice in one place: new",
  ]);
  check([], { gone: "r" }, {}, ["gap reason matches 0 tests: gone"]);
  // The runner would excuse both of these for one reason.
  assert.deepEqual(
    smokeRecord(
      {
        suites: [
          { file: "a.spec.ts", specs: [spec("twin", "skipped")] },
          { file: "b.spec.ts", specs: [spec("twin", "passed")] },
        ],
      },
      { twin: "r" },
    ).problems,
    ["gap reason matches 2 tests: twin"],
  );
});

test("smoke-skip-manifest.json records every production smoke test", (t) => {
  // RA-9377: production smoke runs only after merge, so an undeclared skip used to be
  // found there, as a red run on main. This asks the question in the pull request.
  const raw = readFileSync(
    new URL("../smoke-skip-manifest.json", import.meta.url),
    "utf8",
  ).replaceAll("\r\n", "\n");
  const manifest = JSON.parse(raw);
  // JSON.parse keeps the last of two equal names, so a repeat is lost when written back.
  assert.ok(
    `${JSON.stringify(manifest, null, 2)}\n` === raw,
    "smoke-skip-manifest.json repeats a name, or is not formatted by prettier",
  );

  // A file of its own, so a log line from a spec cannot spoil the listing.
  const folder = mkdtempSync(join(tmpdir(), "smoke-listing-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const listing = join(folder, "listing.json");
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
      // A scheduled production run, and nothing from the caller but the basics.
      env: {
        ...Object.fromEntries(
          ["PATH", "HOME", "TMPDIR", "TEMP", "SystemRoot"]
            .filter((name) => process.env[name] !== undefined)
            .map((name) => [name, process.env[name]]),
        ),
        CI: "true",
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "schedule",
        GITHUB_REF: "refs/heads/main",
        GITHUB_REF_NAME: "main",
        GITHUB_SHA: "0".repeat(40),
        GITHUB_WORKFLOW: "Smoke — Production",
        PLAYWRIGHT_BASE_URL: "https://restoreassist.app",
        EXPECTED_DEPLOYMENT_SHA: "0".repeat(40),
        EXPECTED_DATABASE_FINGERPRINT: "placeholder",
        PLAYWRIGHT_JSON_OUTPUT_NAME: listing,
      },
      encoding: "utf8",
      timeout: 120_000,
    },
  );
  assert.equal(
    listed.status,
    0,
    `${listed.error ?? ""}${listed.stdout}${listed.stderr}`,
  );

  const { record, problems } = smokeRecord(
    JSON.parse(readFileSync(listing, "utf8")),
    manifest.production,
  );
  assert.deepEqual(problems, []);
  assert.deepEqual(manifest.production_tests, record);
});
