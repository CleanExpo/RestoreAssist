import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";

import playwrightConfig from "../../../config/playwright.config";

/**
 * RA-7648. The live-site smoke (smoke-prod.yml) loads every spec under e2e/
 * before --grep picks the @smoke tests. On 21/09 PR #2264 added walkthrough
 * specs that throw at import for any non-local URL, so every fifteen-minute
 * run after it collected zero tests and tested nothing about production.
 *
 * These tests hold the three parts of the fix in place:
 *   1. every smoke project ignores the walkthrough folder;
 *   2. the required Quality Checks job proves the suite still collects, and
 *      fails on a collection error or on 0 tests;
 *   3. a red production smoke opens one issue, not one per run;
 *   4. a green run closes that issue, so the next outage opens a fresh one
 *      (RA-8054);
 *   5. the Playwright browser download retries before it fails (RA-8054);
 *   6. the smoke job generates the Prisma client, as Quality Checks does, so a
 *      spec that loads in the collection step also loads here (RA-9229).
 *
 * The workflow steps are executed, not just read: each `run:` block is handed
 * to `bash -e` (GitHub's default shell) with `npx` or `gh` replaced by a stub,
 * so a step that cannot fail, or that opens a second issue, fails here.
 */

type Step = {
  name?: string;
  id?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
};
type Job = { permissions?: Record<string, string>; steps: Step[] };
type Workflow = { permissions?: Record<string, string>; jobs: Record<string, Job> };

function workflow(file: string): Workflow {
  return parse(
    readFileSync(join(process.cwd(), ".github/workflows", file), "utf8"),
  ) as Workflow;
}

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Runs a step's `run:` block under bash -e with one command stubbed. */
function runStep(
  script: string,
  stubName: string,
  stubBody: string,
  env: Record<string, string>,
) {
  const dir = mkdtempSync(join(tmpdir(), "smoke-gate-"));
  scratch.push(dir);
  const stub = join(dir, stubName);
  writeFileSync(stub, `#!/bin/sh\n${stubBody}\n`);
  chmodSync(stub, 0o755);
  const file = join(dir, "step.sh");
  writeFileSync(file, script);
  const log = join(dir, "calls.log");
  const result = spawnSync("bash", ["-e", file], {
    encoding: "utf8",
    env: {
      PATH: `${dir}:${process.env.PATH ?? ""}`,
      HOME: dir,
      CALLS: log,
      ...env,
    },
  });
  const calls = existsSync(log) ? readFileSync(log, "utf8") : "";
  return { status: result.status, output: `${result.stdout}${result.stderr}`, calls };
}

describe("the smoke projects never load the walkthrough specs", () => {
  const walkthroughSpec = join(process.cwd(), "e2e/walkthrough/owner.spec.ts");
  const authSetup = join(process.cwd(), "e2e/auth.setup.ts");
  const smokeSpec = join(process.cwd(), "e2e/health.spec.ts");

  function ignores(project: string, file: string): boolean {
    const found = playwrightConfig.projects?.find((p) => p.name === project);
    expect(found, `project ${project} exists`).toBeDefined();
    const raw = found?.testIgnore;
    const patterns = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
    return patterns.some((p) => p instanceof RegExp && p.test(file));
  }

  // A project-level testIgnore REPLACES the top-level one, so each project
  // has to carry both patterns itself.
  it.each(["chromium", "mobile-chrome", "tablet-chrome"])(
    "%s ignores e2e/walkthrough/ and still ignores auth.setup",
    (project) => {
      expect(ignores(project, walkthroughSpec)).toBe(true);
      expect(ignores(project, authSetup)).toBe(true);
      expect(ignores(project, smokeSpec)).toBe(false);
    },
  );
});

describe("Quality Checks proves the production smoke suite still collects", () => {
  const steps = workflow("pr-checks.yml").jobs.quality.steps;
  const collect = steps.find(
    (s) => s.run?.includes("--grep @smoke") && s.run.includes("--list"),
  );

  it("has the collection step, after npm ci, aimed at the production URL", () => {
    expect(collect, "a --grep @smoke --list step in the quality job").toBeDefined();
    const npmCi = steps.findIndex((s) => s.run?.trim() === "npm ci");
    expect(npmCi).toBeGreaterThanOrEqual(0);
    expect(steps.indexOf(collect as Step)).toBeGreaterThan(npmCi);
  });

  const stub =
    'printf "%s|%s\\n" "$PLAYWRIGHT_BASE_URL" "$*" >> "$CALLS"\nprintf "%s\\n" "$FAKE_OUT"\nexit "$FAKE_RC"';

  it("passes when the suite collects more than 0 tests, running the smoke command", () => {
    const r = runStep(collect?.run ?? "exit 99", "npx", stub, {
      FAKE_RC: "0",
      FAKE_OUT: "Listing tests:\nTotal: 17 tests in 6 files",
    });
    expect(r.status).toBe(0);
    expect(r.calls).toContain("https://restoreassist.app|");
    expect(r.calls).toContain(
      "--no-install playwright test -c config/playwright.config.ts --grep @smoke --project=chromium --no-deps --list",
    );
  });

  it("fails when collection exits non-zero (the 21/09 walkthrough crash)", () => {
    const r = runStep(collect?.run ?? "exit 0", "npx", stub, {
      FAKE_RC: "1",
      FAKE_OUT:
        'Error: walkthrough refuses non-local base URL "https://restoreassist.app"\nTotal: 0 tests in 0 files',
    });
    expect(r.status).not.toBe(0);
  });

  it("fails when the suite collects 0 tests even though it exits 0", () => {
    const r = runStep(collect?.run ?? "exit 0", "npx", stub, {
      FAKE_RC: "0",
      FAKE_OUT: "Listing tests:\nTotal: 0 tests in 0 files",
    });
    expect(r.status).not.toBe(0);
  });
});

// PR 2943 gave a spec a top-level import of PrismaClient. The collection step
// above passed, because `npm ci` there generates the client. The smoke job
// installs with --ignore-scripts, which does not, so it loaded zero tests.
describe("the smoke job has the generated Prisma client the collection step has (RA-9229)", () => {
  const steps = workflow("smoke-prod.yml").jobs.smoke.steps;
  const generate = steps.findIndex(
    (s) => s.run?.trim() === "npx --no-install prisma generate",
  );

  it("generates it after the install that skips scripts and before the user flows", () => {
    const install = steps.findIndex((s) => s.run?.trim() === "npm ci --ignore-scripts");
    expect(install).toBeGreaterThanOrEqual(0);
    expect(generate).toBeGreaterThan(install);
    expect(generate).toBeLessThan(steps.findIndex((s) => s.id === "flows"));
  });

  // The whole step, so nothing can be added to it: no condition, no ignored
  // failure, no other folder or shell, and no secret (generating needs none).
  it("is exactly that command, with no condition and no secret", () => {
    expect(steps[generate]).toEqual({
      name: "Generate Prisma client",
      run: "npx --no-install prisma generate",
    });
  });
});

describe("a red production smoke opens one issue, not one per run", () => {
  const wf = workflow("smoke-prod.yml");
  const smokeSteps = wf.jobs.smoke.steps;
  const last = smokeSteps.find((s) => s.name === "Open one issue while production smoke is red");
  if (!last) throw new Error("open-issue step not found in smoke-prod.yml");

  it("lets only the smoke job write issues", () => {
    expect(wf.jobs.smoke.permissions).toEqual({ contents: "read", issues: "write" });
    expect(wf.permissions).toEqual({ contents: "read" });
  });

  it("ends with a failure-only issue step that ignores the deliberate stale red", () => {
    expect(last.if).toContain("failure()");
    // Flows red, or a failure that is not the daily stale/unverifiable exit.
    expect(last.if).toContain("steps.flows.outcome == 'failure'");
    expect(last.if).toContain("steps.freshness.outputs.stale == ''");
    expect(smokeSteps.some((s) => s.id === "flows")).toBe(true);
    expect(smokeSteps.some((s) => s.id === "freshness")).toBe(true);
    expect(last.env?.GH_TOKEN).toBe("${{ secrets.GITHUB_TOKEN }}");
  });

  const gh =
    'printf "%s\\n" "$*" >> "$CALLS"\ncase "$1 $2" in\n  "issue list") printf "%s\\n" "$FAKE_OPEN" ;;\nesac\nexit 0';

  it("opens exactly one labelled issue when none is open", () => {
    const r = runStep(last.run ?? "exit 99", "gh", gh, {
      FAKE_OPEN: "0",
      RUN_URL: "https://example.test/run/1",
    });
    expect(r.status).toBe(0);
    const creates = r.calls.split("\n").filter((l) => l.startsWith("issue create"));
    expect(creates).toHaveLength(1);
    expect(creates[0]).toContain("--label smoke-prod-red");
    expect(r.calls).toMatch(/^issue list .*--label smoke-prod-red.*--state open/m);
  });

  it("opens nothing while a smoke-prod-red issue is already open", () => {
    const r = runStep(last.run ?? "exit 99", "gh", gh, {
      FAKE_OPEN: "1",
      RUN_URL: "https://example.test/run/2",
    });
    expect(r.status).toBe(0);
    expect(r.calls).not.toMatch(/^issue create/m);
  });
});

describe("a green production smoke closes the open outage issue (RA-8054)", () => {
  const wf = workflow("smoke-prod.yml");
  const smokeSteps = wf.jobs.smoke.steps;
  const close = smokeSteps.find((s) => s.name?.startsWith("Close the open smoke-prod issue"));

  it("has a success-only close step that uses the job's GITHUB_TOKEN", () => {
    expect(close, "a close-on-green step in the smoke job").toBeDefined();
    expect(close?.if).toBe("success()");
    expect(close?.env?.GH_TOKEN).toBe("${{ secrets.GITHUB_TOKEN }}");
    // It must come after every step whose failure means production is red.
    const flows = smokeSteps.findIndex((s) => s.id === "flows");
    expect(smokeSteps.indexOf(close as Step)).toBeGreaterThan(flows);
  });

  // `issue list` prints the numbers in $FAKE_OPEN; `issue close` exits
  // $FAKE_CLOSE_RC (default 0).
  const gh =
    'printf "%s\\n" "$*" >> "$CALLS"\ncase "$1 $2" in\n  "issue list") [ -n "$FAKE_OPEN" ] && printf "%s\\n" $FAKE_OPEN ;;\n  "issue close") exit "${FAKE_CLOSE_RC:-0}" ;;\nesac\nexit 0';

  it("finds issues the way the open step does: open and labelled smoke-prod-red", () => {
    const r = runStep(close?.run ?? "exit 99", "gh", gh, {
      FAKE_OPEN: "2453",
      RUN_URL: "https://example.test/run/3",
    });
    expect(r.status).toBe(0);
    expect(r.calls).toMatch(/^issue list .*--label smoke-prod-red.*--state open/m);
  });

  it("closes every open smoke-prod-red issue with a comment linking the green run", () => {
    const r = runStep(close?.run ?? "exit 99", "gh", gh, {
      FAKE_OPEN: "2453 2460",
      RUN_URL: "https://example.test/run/4",
    });
    expect(r.status).toBe(0);
    const closes = r.calls.split("\n").filter((l) => l.startsWith("issue close"));
    expect(closes).toHaveLength(2);
    expect(closes[0]).toMatch(/^issue close 2453 /);
    expect(closes[1]).toMatch(/^issue close 2460 /);
    expect(r.calls).toContain("https://example.test/run/4");
  });

  it("closes nothing when no smoke-prod-red issue is open", () => {
    const r = runStep(close?.run ?? "exit 99", "gh", gh, {
      FAKE_OPEN: "",
      RUN_URL: "https://example.test/run/5",
    });
    expect(r.status).toBe(0);
    expect(r.calls).not.toMatch(/^issue close/m);
  });

  it("fails the step when a close fails, rather than leaving the issue open silently", () => {
    const r = runStep(close?.run ?? "exit 0", "gh", gh, {
      FAKE_OPEN: "2453",
      FAKE_CLOSE_RC: "1",
      RUN_URL: "https://example.test/run/6",
    });
    expect(r.status).not.toBe(0);
  });
});

describe("the Playwright browser install retries a transient failure (RA-8054)", () => {
  const install = workflow("smoke-prod.yml").jobs.smoke.steps.find(
    (s) => s.name === "Install Playwright browsers",
  );

  // Fails the first $FAKE_FAILS calls, then succeeds. Every call is logged.
  const npx =
    'printf "%s\\n" "$*" >> "$CALLS"\nn=$(wc -l < "$CALLS")\n[ "$n" -gt "$FAKE_FAILS" ] || exit 1\nexit 0';
  const env = (fails: string) => ({ FAKE_FAILS: fails, INSTALL_BACKOFF_SECONDS: "0" });
  const attempts = (calls: string) =>
    calls.split("\n").filter((l) => l === "--no-install playwright install --with-deps chromium");

  it("installs once when the first attempt succeeds", () => {
    const r = runStep(install?.run ?? "exit 99", "npx", npx, env("0"));
    expect(r.status).toBe(0);
    expect(attempts(r.calls)).toHaveLength(1);
  });

  it("succeeds on the third attempt after two failures (the 12/11 DNS blips)", () => {
    const r = runStep(install?.run ?? "exit 99", "npx", npx, env("2"));
    expect(r.status).toBe(0);
    expect(attempts(r.calls)).toHaveLength(3);
  });

  it("stops after three attempts and fails the step", () => {
    const r = runStep(install?.run ?? "exit 0", "npx", npx, env("99"));
    expect(r.status).not.toBe(0);
    expect(attempts(r.calls)).toHaveLength(3);
    expect(r.output).toContain("failed after 3 attempts");
  });
});
