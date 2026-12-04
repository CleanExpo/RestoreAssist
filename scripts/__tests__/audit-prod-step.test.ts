/**
 * RA-8830: which audit does the "Audit dependencies" step in pr-checks.yml run,
 * and against which baseline? The step is read out of the workflow and run, as
 * written, in a depth-1 clone of a throwaway repository, the way
 * actions/checkout leaves it. A stub `npm` records the arguments and keeps a
 * copy of the baseline lockfile, so nothing here touches the network.
 *
 * The rule is an allow-list: the full audit is the default. Only a pull request,
 * or a hand-started run on a feature branch that has commits of its own, is
 * compared with a baseline.
 */

import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import yaml from "js-yaml";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { evaluatePr, type AdvisoryLookup } from "../lib/audit-prod-cves";

const workflow = yaml.load(
  readFileSync(
    path.resolve(__dirname, "../../.github/workflows/pr-checks.yml"),
    "utf8",
  ),
) as {
  jobs: { quality: { steps: Array<{ name?: string; run?: string }> } };
};
const STEP = workflow.jobs.quality.steps.find(
  (s) => s.name === "Audit dependencies",
)?.run as string;

const root = mkdtempSync(path.join(tmpdir(), "audit-step-"));
const origin = path.join(root, "origin");
const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8" })
    .toString()
    .trim();
}

function lockfile(...names: string[]): string {
  const packages: Record<string, { version: string }> = {
    "": { version: "1.0.0" },
  };
  for (const name of names) {
    packages[`node_modules/${name}`] = { version: "1.0.0" };
  }
  return JSON.stringify({ lockfileVersion: 3, packages });
}

function commit(file: string, content: string, message: string): string {
  writeFileSync(path.join(origin, file), content);
  git(origin, "add", file);
  git(origin, "commit", "-q", "-m", message);
  return git(origin, "rev-parse", "HEAD");
}

const sha: Record<string, string> = {};

beforeAll(() => {
  mkdirSync(origin);
  git(origin, "init", "-q", "-b", "main");
  // What GitHub allows and a bare file:// remote does not by default.
  git(origin, "config", "uploadpack.allowFilter", "true");
  git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
  commit("package-lock.json", lockfile("inherited"), "old main");
  sha.fork = commit("notes.txt", "fork point", "fork point");

  // A feature branch with no dependency change.
  git(origin, "checkout", "-q", "-b", "claude/clean", sha.fork);
  commit("feature.txt", "work", "feature");

  // A feature branch that adds a vulnerable package.
  git(origin, "checkout", "-q", "-b", "claude/adds", sha.fork);
  sha.adds = commit("package-lock.json", lockfile("inherited", "badpkg"), "add");

  // main moves on after the fork, with a lockfile change of its own.
  git(origin, "checkout", "-q", "main");
  sha.tip = commit(
    "package-lock.json",
    lockfile("inherited", "mainonly"),
    "tip",
  );

  // The vulnerable branch with main merged into it: a two-parent tip, which is
  // what `gh pr update-branch` leaves behind.
  git(origin, "checkout", "-q", "-b", "claude/updated", sha.adds);
  git(origin, "merge", "-q", "--no-ff", "-X", "ours", "-m", "update", "main");
  sha.updated = git(origin, "rev-parse", "HEAD");

  // GitHub's synthetic pull-request merge: base tip first, PR head second.
  git(origin, "checkout", "-q", "-b", "synthetic", sha.tip);
  git(
    origin,
    "merge",
    "-q",
    "--no-ff",
    "-X",
    "theirs",
    "-m",
    "synthetic",
    "claude/adds",
  );

  // A branch that merely points at a commit already on main.
  git(origin, "branch", "claude/points-at-main", sha.fork);
  git(origin, "tag", "v1", sha.adds);

  // A branch with no history in common with main.
  git(origin, "checkout", "-q", "--orphan", "claude/orphan");
  git(origin, "rm", "-q", "-rf", ".");
  commit("package-lock.json", lockfile("badpkg"), "orphan");
  git(origin, "checkout", "-q", "main");
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

interface Outcome {
  status: number | null;
  log: string;
  npmArgs: string | null;
  baseline: string | null;
  head: string;
}

interface StepEnv {
  event: string;
  ref: string;
  prBase?: string;
  prHead?: string;
  /** What the stub `npm` exits with: the audit's verdict. */
  npmExit?: number;
}

function runStep(
  branch: string,
  env: StepEnv,
  beforeRun?: (work: string) => void,
): Outcome {
  const dir = mkdtempSync(path.join(root, "run-"));
  const work = path.join(dir, "work");
  git(
    root,
    "clone",
    "-q",
    "--depth=1",
    "--branch",
    branch,
    `file://${origin}`,
    work,
  );
  const bin = path.join(dir, "bin");
  const temp = path.join(dir, "temp");
  mkdirSync(bin);
  mkdirSync(temp);
  writeFileSync(
    path.join(bin, "npm"),
    [
      "#!/bin/sh",
      'echo "$*" > "$RUNNER_TEMP/npm-args"',
      'for a in "$@"; do case "$a" in --base-lockfile=*) cp "${a#--base-lockfile=}" "$RUNNER_TEMP/seen-base";; esac; done',
      `exit ${env.npmExit ?? 0}`,
    ].join("\n"),
  );
  chmodSync(path.join(bin, "npm"), 0o755);
  writeFileSync(path.join(dir, "step.sh"), STEP);
  beforeRun?.(work);
  // GitHub's default shell for a `run:` step is `bash -e`.
  const result = spawnSync("bash", ["-e", path.join(dir, "step.sh")], {
    cwd: work,
    encoding: "utf8",
    env: {
      ...gitEnv,
      PATH: `${bin}:${process.env.PATH}`,
      RUNNER_TEMP: temp,
      AUDIT_EVENT: env.event,
      AUDIT_REF: env.ref,
      PR_BASE_SHA: env.prBase ?? "",
      PR_HEAD_SHA: env.prHead ?? "",
    },
  });
  const read = (name: string) =>
    existsSync(path.join(temp, name))
      ? readFileSync(path.join(temp, name), "utf8")
      : null;
  return {
    status: result.status,
    log: `${result.stdout}${result.stderr}`,
    npmArgs: read("npm-args")?.trim() ?? null,
    baseline: read("seen-base"),
    head: readFileSync(path.join(work, "package-lock.json"), "utf8"),
  };
}

const badLookup: AdvisoryLookup = async (query) => {
  if (!query.badpkg) return {};
  return {
    badpkg: [
      {
        severity: "high",
        title: "planted",
        url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc",
        vulnerable_versions: "*",
      },
    ],
  };
};

async function addedNames(outcome: Outcome): Promise<string[]> {
  const result = await evaluatePr({
    headLockfile: JSON.parse(outcome.head),
    baseLockfile: JSON.parse(outcome.baseline as string),
    ignoredGhsas: new Set(),
    lookup: badLookup,
  });
  return result.added.map((f) => f.name);
}

function expectFull(outcome: Outcome) {
  expect(outcome.status, outcome.log).toBe(0);
  expect(outcome.npmArgs).toBe("run audit:prod");
}

function expectBaseline(outcome: Outcome, expected: string) {
  expect(outcome.status, outcome.log).toBe(0);
  expect(outcome.npmArgs).toContain(
    "run audit:prod -- --mode=pr --base-lockfile=",
  );
  expect(outcome.baseline).toBe(expected);
}

function expectFailClosed(outcome: Outcome) {
  expect(outcome.status, outcome.log).not.toBe(0);
  expect(outcome.npmArgs).toBeNull();
}

describe("the full audit stays the default", () => {
  it("push", () => {
    expectFull(
      runStep("claude/adds", {
        event: "push",
        ref: "refs/heads/codex/field-runtime-policy",
      }),
    );
  });

  it("the daily schedule on main", () => {
    expectFull(runStep("main", { event: "schedule", ref: "refs/heads/main" }));
  });

  it("a hand-started run on main", () => {
    expectFull(
      runStep("main", { event: "workflow_dispatch", ref: "refs/heads/main" }),
    );
  });

  it("a hand-started run on sandbox, even with commits of its own", () => {
    expectFull(
      runStep("claude/adds", {
        event: "workflow_dispatch",
        ref: "refs/heads/sandbox",
      }),
    );
  });

  it("a hand-started run on a tag", () => {
    expectFull(
      runStep("claude/adds", {
        event: "workflow_dispatch",
        ref: "refs/tags/v1",
      }),
    );
  });

  it("a hand-started run with no ref", () => {
    expectFull(runStep("claude/adds", { event: "workflow_dispatch", ref: "" }));
  });

  it("a branch that only points at a commit already on main", () => {
    expectFull(
      runStep("claude/points-at-main", {
        event: "workflow_dispatch",
        ref: "refs/heads/claude/points-at-main",
      }),
    );
  });
});

describe("a hand-started run on a feature branch", () => {
  const dispatch = (branch: string, beforeRun?: (work: string) => void) =>
    runStep(
      branch,
      { event: "workflow_dispatch", ref: `refs/heads/${branch}` },
      beforeRun,
    );

  it("is compared with the merge base, not main's moved tip, and inherits", async () => {
    const outcome = dispatch("claude/clean");
    expectBaseline(outcome, lockfile("inherited"));
    expect(await addedNames(outcome)).toEqual([]);
  });

  it("still catches a vulnerable package the branch adds", async () => {
    const outcome = dispatch("claude/adds");
    expectBaseline(outcome, lockfile("inherited"));
    expect(await addedNames(outcome)).toEqual(["badpkg"]);
  });

  it("still catches it after main was merged into the branch", async () => {
    const outcome = dispatch("claude/updated");
    expectBaseline(outcome, lockfile("inherited", "mainonly"));
    expect(await addedNames(outcome)).toEqual(["badpkg"]);
  });

  it("fails closed when the branch shares no history with main", () => {
    expectFailClosed(dispatch("claude/orphan"));
  });

  it("fails closed when main cannot be fetched", () => {
    expectFailClosed(
      dispatch("claude/clean", (work) => {
        git(work, "remote", "set-url", "origin", `file://${root}/missing`);
      }),
    );
  });
});

describe("a pull request", () => {
  const pull = (branch: string, prBase?: string, prHead?: string) =>
    runStep(branch, {
      event: "pull_request",
      ref: "refs/pull/0/merge",
      prBase,
      prHead,
    });

  it("takes the first parent of GitHub's synthetic merge", () => {
    // The event's base sha is older than the base the merge was built on.
    expectBaseline(
      pull("synthetic", sha.fork, sha.adds),
      lockfile("inherited", "mainonly"),
    );
  });

  it("does not trust the first parent of a branch's own merge commit", async () => {
    // The release gate's local mirror checks out the branch itself.
    const outcome = pull("claude/updated", sha.tip, sha.updated);
    expectBaseline(outcome, lockfile("inherited", "mainonly"));
    expect(await addedNames(outcome)).toEqual(["badpkg"]);
  });

  it("uses the given base sha for a single-parent head", () => {
    expectBaseline(
      pull("claude/adds", sha.fork, sha.adds),
      lockfile("inherited"),
    );
  });

  it("fails closed with no way to identify the base", () => {
    expectFailClosed(pull("claude/adds"));
  });
});

// Findings (1) and "could not check" (2) must reach the step on every path.
describe("the audit's exit code is the step's exit code", () => {
  const paths: Array<[string, string, () => StepEnv]> = [
    [
      "push",
      "claude/adds",
      () => ({ event: "push", ref: "refs/heads/codex/field-runtime-policy" }),
    ],
    [
      "a hand-started run on main",
      "main",
      () => ({ event: "workflow_dispatch", ref: "refs/heads/main" }),
    ],
    [
      "a branch at a commit already on main",
      "claude/points-at-main",
      () => ({
        event: "workflow_dispatch",
        ref: "refs/heads/claude/points-at-main",
      }),
    ],
    [
      "a hand-started run on a feature branch",
      "claude/adds",
      () => ({ event: "workflow_dispatch", ref: "refs/heads/claude/adds" }),
    ],
    [
      "a pull request",
      "synthetic",
      () => ({
        event: "pull_request",
        ref: "refs/pull/0/merge",
        prBase: sha.tip,
        prHead: sha.adds,
      }),
    ],
  ];

  describe.each(paths)("%s", (_name, branch, env) => {
    it.each([1, 2])("exit %i", (code) => {
      const outcome = runStep(branch, { ...env(), npmExit: code });
      expect(outcome.npmArgs, outcome.log).toContain("run audit:prod");
      expect(outcome.status, outcome.log).toBe(code);
    });
  });
});
