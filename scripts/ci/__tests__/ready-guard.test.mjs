// RA-8888: a pull request may stay ready for review only while its exact head
// commit is green, carries a successful nexus/release-receipt and has no open
// review thread. #2745 was marked ready three times with five open threads, no
// receipt and a failing check; #2713 four times with no receipt. These tests pin
// the decision (scripts/ci/lib/ready-guard.mjs) and the workflow that runs it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";

import { COMMENT_MARKER, decideReadiness, GUARD_CHECK_NAME, guardComment, main } from "../lib/ready-guard.mjs";

const SHA = "1111111111111111111111111111111111111111";
const OTHER = "2222222222222222222222222222222222222222";

const run = (id, name, status, conclusion = null, head_sha = SHA) => ({ id, name, status, conclusion, head_sha });
const receipt = (state) => ({ context: "nexus/release-receipt", state });
const open = { isResolved: false };
const resolved = { isResolved: true };

const green = () => ({
  isDraft: false,
  headSha: SHA,
  checkRuns: [run(1, "Quality Checks", "completed", "success"), run(2, "Lint", "completed", "skipped"), run(3, "Docs", "completed", "neutral")],
  statuses: [receipt("success")],
  threads: [resolved, resolved],
});

test("the real #2745 shape: five open threads, no receipt, one failing check -> draft with three reasons", () => {
  const d = decideReadiness({
    isDraft: false,
    headSha: SHA,
    checkRuns: [run(1, "Quality Checks", "completed", "failure"), run(2, "Build", "completed", "success")],
    statuses: [],
    threads: [open, open, open, open, open, resolved],
  });
  assert.equal(d.action, "draft");
  assert.equal(d.reasons.length, 3, d.reasons.join("\n"));
  assert.match(d.reasons.join("\n"), /Quality Checks.*failure/);
  assert.match(d.reasons.join("\n"), /no nexus\/release-receipt status/);
  assert.match(d.reasons.join("\n"), /5 unresolved review threads/);
  assert.equal(d.waitable, false, "a failed check is final for this commit; do not wait on it");
});

test("all checks green, receipt success and no open thread -> none", () => {
  assert.deepEqual(decideReadiness(green()), { action: "none", reasons: [], waitable: false });
});

test("a draft pull request is never touched, however red", () => {
  const d = decideReadiness({ ...green(), isDraft: true, statuses: [], checkRuns: [run(1, "x", "completed", "failure")], threads: [open] });
  assert.deepEqual(d, { action: "none", reasons: [], waitable: false });
});

test("a check still running counts as not green", () => {
  const input = green();
  input.checkRuns.push(run(9, "E2E", "in_progress"));
  const d = decideReadiness(input);
  assert.equal(d.action, "draft");
  assert.equal(d.reasons.length, 1);
  assert.match(d.reasons[0], /E2E.*in_progress/);
  assert.equal(d.waitable, true, "only pending items: the runner may wait for them to settle");
});

test("a pending receipt counts as not green", () => {
  const d = decideReadiness({ ...green(), statuses: [receipt("pending")] });
  assert.equal(d.action, "draft");
  assert.match(d.reasons[0], /nexus\/release-receipt is pending/);
  assert.equal(d.waitable, true);
});

test("a failed or errored receipt is final", () => {
  for (const state of ["failure", "error"]) {
    const d = decideReadiness({ ...green(), statuses: [receipt(state)] });
    assert.equal(d.action, "draft");
    assert.match(d.reasons[0], new RegExp(`nexus/release-receipt is ${state}`));
    assert.equal(d.waitable, false);
  }
});

test("other commit statuses do not stand in for the receipt", () => {
  const d = decideReadiness({ ...green(), statuses: [{ context: "nexus/other", state: "success" }] });
  assert.equal(d.action, "draft");
  assert.match(d.reasons[0], /no nexus\/release-receipt status/);
});

test("every non-green conclusion is a failure", () => {
  for (const conclusion of ["failure", "cancelled", "timed_out", "action_required", "stale", "startup_failure", null]) {
    const input = green();
    input.checkRuns.push(run(9, "Probe", "completed", conclusion));
    const d = decideReadiness(input);
    assert.equal(d.action, "draft", String(conclusion));
    assert.equal(d.waitable, false, String(conclusion));
  }
});

test("only the latest run of each check counts; a cancelled earlier attempt does not", () => {
  const input = green();
  input.checkRuns.push(run(10, "Receipt", "completed", "cancelled"), run(11, "Receipt", "completed", "success"));
  assert.equal(decideReadiness(input).action, "none");
  input.checkRuns.push(run(12, "Receipt", "queued"));
  assert.equal(decideReadiness(input).action, "draft", "a newer queued rerun is pending");
});

test("the guard ignores its own check run, and runs on another commit", () => {
  const input = green();
  input.checkRuns.push(run(20, GUARD_CHECK_NAME, "in_progress"), run(21, "Old", "completed", "failure", OTHER));
  assert.equal(decideReadiness(input).action, "none");
});

test("no check run at all on the head is not green: it waits, it does not pass", () => {
  const d = decideReadiness({ ...green(), checkRuns: [run(20, GUARD_CHECK_NAME, "in_progress")] });
  assert.equal(d.action, "draft");
  assert.match(d.reasons[0], /no check run/);
  assert.equal(d.waitable, true);
});

test("one open thread is enough, and is final", () => {
  const d = decideReadiness({ ...green(), threads: [open] });
  assert.equal(d.action, "draft");
  assert.match(d.reasons[0], /1 unresolved review thread\b/);
  assert.equal(d.waitable, false);
});

test("malformed input fails closed", () => {
  assert.throws(() => decideReadiness({ ...green(), headSha: "" }), /headSha/);
  assert.throws(() => decideReadiness({ ...green(), checkRuns: undefined }), /checkRuns/);
  assert.throws(() => decideReadiness({ ...green(), statuses: "x" }), /statuses/);
  assert.throws(() => decideReadiness({ ...green(), threads: null }), /threads/);
  assert.throws(() => decideReadiness({ ...green(), isDraft: "no" }), /isDraft/);
});

test("the comment carries the marker, the head and every reason", () => {
  const body = guardComment({ headSha: SHA, reasons: ["a", "b"], drafted: true });
  assert.ok(body.startsWith(COMMENT_MARKER));
  assert.match(body, new RegExp(SHA));
  assert.match(body, /- a\n- b/);
  assert.match(body, /converted back to draft/);
  assert.match(guardComment({ headSha: SHA, reasons: ["a"], drafted: false }), /could not convert/);
});

// ---- workflow shape -------------------------------------------------------

const wfText = readFileSync(new URL("../../../.github/workflows/ready-guard.yml", import.meta.url), "utf8");
const wf = parse(wfText);
const job = wf.jobs["ready-guard"];

test("runs on ready_for_review, synchronize and reopened pull requests, never pull_request_target", () => {
  assert.deepEqual(Object.keys(wf.on), ["pull_request"]);
  assert.deepEqual([...wf.on.pull_request.types].sort(), ["ready_for_review", "reopened", "synchronize"]);
  const code = wfText.split("\n").filter((l) => !l.trimStart().startsWith("#")).join("\n");
  assert.ok(!code.includes("pull_request_target"));
});

test("minimal token: pull-requests write, everything else read, nothing at job level", () => {
  assert.deepEqual(wf.permissions, { contents: "read", "pull-requests": "write", checks: "read", statuses: "read" });
  assert.equal(job.permissions, undefined);
});

test("the job is named as the guard excludes itself, skips forks and drafts, and is time-limited", () => {
  assert.equal(job.name, GUARD_CHECK_NAME);
  assert.ok(job.if.includes("github.event.pull_request.head.repo.full_name == github.repository"));
  assert.ok(job.if.includes("github.event.pull_request.draft == false"));
  assert.ok(Number.isInteger(job["timeout-minutes"]) && job["timeout-minutes"] <= 60);
  const settle = Number(job.steps.find((s) => s.env?.SETTLE_MINUTES)?.env.SETTLE_MINUTES);
  assert.ok(settle > 0 && settle < job["timeout-minutes"], "the settle wait must end before the job is killed");
  assert.equal(wf.concurrency["cancel-in-progress"], true);
  assert.match(wf.concurrency.group, /github\.event\.pull_request\.number/);
});

test("runs the default branch's copy of the guard, pins actions, keeps no credential, passes values through env", () => {
  const checkout = job.steps.find((s) => s.uses?.startsWith("actions/checkout@"));
  assert.equal(checkout.with.ref, "${{ github.event.repository.default_branch }}");
  assert.equal(checkout.with["persist-credentials"], false);
  for (const step of job.steps.filter((s) => s.uses)) assert.match(step.uses, /^actions\/[a-z-]+@[0-9a-f]{40}$/);
  for (const step of job.steps.filter((s) => s.run)) assert.ok(!step.run.includes("${{"), `inline expression in run: ${step.run}`);
  const guard = job.steps.find((s) => s.run?.trim() === "node scripts/ci/ready-guard.mjs");
  assert.ok(guard, "the guard step runs the entry");
  assert.equal(guard.env.HEAD_SHA, "${{ github.event.pull_request.head.sha }}");
  assert.equal(guard.env.PR_NUMBER, "${{ github.event.pull_request.number }}");
  assert.equal(guard.env.GH_TOKEN, "${{ github.token }}");
});

// ---- runner, against a fake `gh api` ---------------------------------------

const ENV = { GITHUB_REPOSITORY: "o/r", PR_NUMBER: "7", HEAD_SHA: SHA, SETTLE_MINUTES: "10", POLL_SECONDS: "60" };

/** A fake GitHub whose state can change between polls. Records every write. */
function fakeGitHub({ pr = {}, runs, statuses, threads = [], comments = [], convert = "ok" }) {
  const writes = [];
  let clock = 0;
  const api = async (args) => {
    const path = args.find((a) => !a.startsWith("-") && a !== "graphql") ?? "";
    if (args[0] === "graphql") {
      const q = args.find((a) => a.startsWith("query=")) ?? "";
      if (q.includes("convertPullRequestToDraft")) {
        writes.push("convert");
        if (convert !== "ok") throw Object.assign(new Error("api failed"), { stderr: convert });
        return { data: { convertPullRequestToDraft: { pullRequest: { isDraft: true } } } };
      }
      return { data: { repository: { pullRequest: { reviewThreads: { nodes: threads, pageInfo: { hasNextPage: false, endCursor: null } } } } } };
    }
    if (args[0] === "-X") {
      writes.push(`${args[1]} ${args[2]}`);
      return {};
    }
    if (path === "repos/o/r/pulls/7") return { state: "open", draft: false, node_id: "PR_x", head: { sha: SHA }, ...pr };
    if (path.includes("/check-runs")) {
      const list = typeof runs === "function" ? runs(clock) : runs;
      return { total_count: list.length, check_runs: list };
    }
    if (path.endsWith("/status?per_page=100")) return { statuses: typeof statuses === "function" ? statuses(clock) : statuses };
    if (path.includes("/comments")) return comments;
    throw new Error(`unexpected api call ${args.join(" ")}`);
  };
  return {
    writes,
    deps: { api, now: () => clock, sleep: async (ms) => void (clock += ms), log: () => {}, error: () => {} },
  };
}

const greenRuns = [run(1, "Quality Checks", "completed", "success")];

test("runner: bad input exits 2 before any call", async () => {
  const gh = fakeGitHub({ runs: greenRuns, statuses: [receipt("success")] });
  assert.equal(await main({ env: { ...ENV, HEAD_SHA: "nope" }, ...gh.deps }), 2);
  assert.deepEqual(gh.writes, []);
});

test("runner: green PR exits 0 and writes nothing", async () => {
  const gh = fakeGitHub({ runs: greenRuns, statuses: [receipt("success")] });
  assert.equal(await main({ env: ENV, ...gh.deps }), 0);
  assert.deepEqual(gh.writes, []);
});

test("runner: a receipt re-run triggered by ready_for_review is waited out, not drafted", async () => {
  const gh = fakeGitHub({ runs: greenRuns, statuses: (t) => [receipt(t < 3 * 60_000 ? "pending" : "success")] });
  assert.equal(await main({ env: ENV, ...gh.deps }), 0);
  assert.deepEqual(gh.writes, []);
});

test("runner: still pending at the deadline drafts and comments once", async () => {
  const gh = fakeGitHub({ runs: [run(1, "E2E", "in_progress")], statuses: [receipt("success")] });
  assert.equal(await main({ env: ENV, ...gh.deps }), 0, "drafted is the action taken; the check stays green");
  assert.deepEqual(gh.writes, ["convert", "POST repos/o/r/issues/7/comments"]);
});

test("runner: a final shortfall drafts at once and updates the existing guard comment, not a look-alike", async () => {
  const forged = { id: 56, user: { type: "User" }, body: `${COMMENT_MARKER}\nnot ours` };
  const mine = { id: 55, user: { type: "Bot" }, body: `${COMMENT_MARKER}\nold` };
  const gh = fakeGitHub({ runs: greenRuns, statuses: [receipt("success")], threads: [open], comments: [forged, mine] });
  assert.equal(await main({ env: ENV, ...gh.deps }), 0);
  assert.deepEqual(gh.writes, ["convert", "PATCH repos/o/r/issues/comments/55"]);
});

test("runner: a refused conversion still comments, then fails red with the error", async () => {
  const errors = [];
  const gh = fakeGitHub({ runs: greenRuns, statuses: [], convert: "Resource not accessible by integration (convertPullRequestToDraft)" });
  assert.equal(await main({ env: ENV, ...gh.deps, error: (m) => errors.push(m) }), 1);
  assert.deepEqual(gh.writes, ["convert", "POST repos/o/r/issues/7/comments"]);
  assert.match(errors.join("\n"), /FAILED to convert PR #7 to draft.*Resource not accessible by integration/);
});

test("runner: a PR already draft, closed, or whose head moved is not judged", async () => {
  for (const pr of [{ draft: true }, { state: "closed" }, { head: { sha: OTHER } }]) {
    const gh = fakeGitHub({ pr, runs: [], statuses: [] });
    assert.equal(await main({ env: ENV, ...gh.deps }), 0, JSON.stringify(pr));
    assert.deepEqual(gh.writes, []);
  }
});
