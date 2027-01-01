import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

import ts from "typescript";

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

/** True when the condition is certain to hold wherever ALLOW_TEST_HELPERS is off. */
function skipsWithoutHelpers(node) {
  if (ts.isParenthesizedExpression(node)) {
    return skipsWithoutHelpers(node.expression);
  }
  if (ts.isBinaryExpression(node)) {
    const operator = node.operatorToken.kind;
    if (operator === ts.SyntaxKind.BarBarToken) {
      return skipsWithoutHelpers(node.left) || skipsWithoutHelpers(node.right);
    }
    if (operator === ts.SyntaxKind.AmpersandAmpersandToken) {
      return skipsWithoutHelpers(node.left) && skipsWithoutHelpers(node.right);
    }
    return (
      operator === ts.SyntaxKind.ExclamationEqualsEqualsToken &&
      node.left.getText() === "process.env.ALLOW_TEST_HELPERS" &&
      ts.isStringLiteralLike(node.right) &&
      node.right.text === "true"
    );
  }
  return false;
}

/**
 * Titles of the @smoke tests in a spec that always skip when ALLOW_TEST_HELPERS is off.
 *
 * Limit: it reads `test.skip(...)` conditions written in the spec itself. A skip decided
 * inside a helper at run time (trial-no-paywall.spec.ts) is seen only by the smoke run.
 */
function helperGatedSmokeTitles(source) {
  const file = ts.createSourceFile(
    "spec.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const titles = [];

  const calls = (statements) =>
    statements
      .filter(ts.isExpressionStatement)
      .map((statement) => statement.expression)
      .filter(ts.isCallExpression);

  function visit(statements, inheritedSmoke, inheritedGate) {
    const found = calls(statements);
    const gated =
      inheritedGate ||
      found.some(
        (call) =>
          call.expression.getText() === "test.skip" &&
          call.arguments.length > 0 &&
          skipsWithoutHelpers(call.arguments[0]),
      );
    for (const call of found) {
      const isTest = call.expression.getText() === "test";
      const isGroup = /^test\.describe(\.\w+)?$/.test(
        call.expression.getText(),
      );
      const body = call.arguments.at(-1);
      if (!(isTest || isGroup) || !body || !ts.isFunctionLike(body)) continue;

      // The tag can sit in the title or in the `{ tag: "@smoke" }` details argument.
      const smoke =
        inheritedSmoke ||
        call.arguments
          .slice(0, -1)
          .some((argument) => argument.getText().includes("@smoke"));
      const inner = ts.isBlock(body.body) ? body.body.statements : [];
      if (isGroup) {
        visit(inner, smoke, gated);
      } else if (
        smoke &&
        (gated ||
          calls(inner).some(
            (skip) =>
              skip.expression.getText() === "test.skip" &&
              skip.arguments.length > 0 &&
              skipsWithoutHelpers(skip.arguments[0]),
          ))
      ) {
        const title = call.arguments[0];
        titles.push(
          ts.isStringLiteralLike(title) ? title.text : title.getText(),
        );
      }
    }
  }

  visit(file.statements, false, false);
  return titles;
}

test("helperGatedSmokeTitles reports only smoke tests that must skip without helpers", () => {
  const off = 'process.env.ALLOW_TEST_HELPERS !== "true"';
  const titles = helperGatedSmokeTitles(`
    test.describe("gated group @smoke", () => {
      test.skip(${off}, "reason");
      test("in describe", async () => {});
    });
    test.describe.serial("open group @smoke", () => {
      test("in test", async () => { test.skip(${off}, "reason"); });
      test("either reason", async () => { test.skip(${off} || !process.env.X, "r"); });
      test("has another login", async () => { test.skip(${off} && !process.env.X, "r"); });
      test("always runs", async () => {});
    });
    test("tag in details", { tag: "@smoke" }, async () => { test.skip(${off}, "r"); });
    test("not smoke", async () => { test.skip(${off}, "reason"); });
  `);
  assert.deepEqual(titles, [
    "in describe",
    "in test",
    "either reason",
    "tag in details",
  ]);
});

test("every smoke test that needs ALLOW_TEST_HELPERS is declared for production", () => {
  // RA-9377: production smoke runs only after merge, so an undeclared skip used to be
  // found there, as a red run on main. This finds it in the pull request instead.
  const root = new URL("../../../e2e/", import.meta.url);
  const gated = readdirSync(root, { recursive: true })
    .filter((name) => name.endsWith(".spec.ts"))
    .flatMap((name) =>
      helperGatedSmokeTitles(readFileSync(new URL(name, root), "utf8")),
    );
  assert.ok(gated.length > 0, "found no helper-gated smoke test to check");

  const manifest = JSON.parse(
    readFileSync(
      new URL("../smoke-skip-manifest.json", import.meta.url),
      "utf8",
    ),
  );
  assert.deepEqual(
    gated.filter((title) => !Object.hasOwn(manifest.production, title)),
    [],
    "declare these under `production` in scripts/ci/smoke-skip-manifest.json",
  );
});
