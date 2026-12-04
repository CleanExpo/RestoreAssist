/**
 * Ready guard (RA-8888). Side-effect free; the CLI entry is
 * scripts/ci/ready-guard.mjs and the workflow is .github/workflows/ready-guard.yml.
 *
 * A pull request may stay ready for review only while its exact head commit:
 *   (a) has every check run completed as success, skipped or neutral,
 *   (b) carries the commit status nexus/release-receipt = success, and
 *   (c) has no unresolved review thread.
 * #2745 was marked ready three times with five open threads, no receipt and a
 * failing check; #2713 four times with no receipt. main requires only the
 * receipt, so nothing else stopped either.
 *
 * Pending is not green. `waitable` says every reason is something still
 * running, so the runner may wait for it to settle (bounded) before drafting.
 * That wait exists because nexus-release-receipt.yml also runs on
 * ready_for_review and marks the receipt pending: without it, readying a green
 * PR would always draft it again.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

export const GUARD_CHECK_NAME = "Ready guard";
export const RECEIPT_CONTEXT = "nexus/release-receipt";
export const COMMENT_MARKER = "<!-- ready-guard:RA-8888 -->";
const GREEN = new Set(["success", "skipped", "neutral"]);

/**
 * @param {{isDraft: boolean, headSha: string, checkRuns: Array<{id:number,name:string,status:string,conclusion:string|null,head_sha:string}>,
 *          statuses: Array<{context:string,state:string}>, threads: Array<{isResolved:boolean}>, selfNames?: string[]}} input
 * @returns {{action: "none"|"draft", reasons: string[], waitable: boolean}}
 */
export function decideReadiness(input) {
  const { isDraft, headSha, checkRuns, statuses, threads, selfNames = [GUARD_CHECK_NAME] } = input ?? {};
  if (typeof isDraft !== "boolean") throw new TypeError("isDraft must be a boolean");
  if (typeof headSha !== "string" || !/^[0-9a-f]{40}$/.test(headSha)) throw new TypeError("headSha must be a 40-character commit SHA");
  if (!Array.isArray(checkRuns)) throw new TypeError("checkRuns must be an array");
  if (!Array.isArray(statuses)) throw new TypeError("statuses must be an array");
  if (!Array.isArray(threads)) throw new TypeError("threads must be an array");

  if (isDraft) return { action: "none", reasons: [], waitable: false };

  const reasons = [];
  let final = false;

  // Latest run per check name on this exact commit; the guard's own run is not judged.
  const latest = new Map();
  for (const r of checkRuns) {
    if (r.head_sha !== headSha || selfNames.includes(r.name)) continue;
    const prev = latest.get(r.name);
    if (!prev || r.id > prev.id) latest.set(r.name, r);
  }
  if (latest.size === 0) reasons.push(`no check run has started on ${headSha.slice(0, 12)} yet`);
  for (const r of [...latest.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    if (r.status !== "completed") reasons.push(`check "${r.name}" is ${r.status}`);
    else if (!GREEN.has(r.conclusion)) {
      reasons.push(`check "${r.name}" finished ${r.conclusion ?? "with no conclusion"}`);
      final = true;
    }
  }

  const receipt = statuses.find((s) => s.context === RECEIPT_CONTEXT);
  if (!receipt) reasons.push(`no ${RECEIPT_CONTEXT} status on this commit`);
  else if (receipt.state === "pending") reasons.push(`${RECEIPT_CONTEXT} is pending`);
  else if (receipt.state !== "success") {
    reasons.push(`${RECEIPT_CONTEXT} is ${receipt.state}`);
    final = true;
  }

  const unresolved = threads.filter((t) => t.isResolved !== true).length;
  if (unresolved > 0) {
    reasons.push(`${unresolved} unresolved review thread${unresolved === 1 ? "" : "s"}`);
    final = true;
  }

  if (reasons.length === 0) return { action: "none", reasons: [], waitable: false };
  return { action: "draft", reasons, waitable: !final };
}

/** The one guard comment. Fixed wording plus check names and counts; no PR text. */
export function guardComment({ headSha, reasons, drafted }) {
  const lead = drafted
    ? "This pull request was converted back to draft by the ready guard (RA-8888)."
    : "The ready guard (RA-8888) could not convert this pull request back to draft; see the failed **Ready guard** check.";
  return [
    COMMENT_MARKER,
    lead,
    "",
    `Head commit \`${headSha}\` is not ready for review:`,
    "",
    ...reasons.map((r) => `- ${r}`),
    "",
    "Mark it ready again once every check on the head is green, nexus/release-receipt is success and every review thread is resolved.",
  ].join("\n");
}

// ---- runner ----------------------------------------------------------------

const exec = promisify(execFile);

/** Run `gh api ...` and parse JSON. Values travel as arguments, never through a shell. */
export async function ghJson(args) {
  const { stdout } = await exec("gh", ["api", ...args], { maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(stdout);
}

const THREADS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String){
  repository(owner:$owner,name:$name){ pullRequest(number:$number){
    reviewThreads(first:100, after:$after){ nodes{ isResolved } pageInfo{ hasNextPage endCursor } } } } }`;

/** Everything the decision needs, read live for one PR and one head SHA. */
export async function readState({ repo, number, headSha, api = ghJson }) {
  const [owner, name] = repo.split("/");
  const pr = await api([`repos/${repo}/pulls/${number}`]);

  const checkRuns = [];
  for (let page = 1; ; page++) {
    const res = await api([`repos/${repo}/commits/${headSha}/check-runs?filter=latest&per_page=100&page=${page}`]);
    checkRuns.push(...res.check_runs);
    if (res.check_runs.length < 100 || checkRuns.length >= res.total_count) break;
  }

  const combined = await api([`repos/${repo}/commits/${headSha}/status?per_page=100`]);

  const threads = [];
  let after = null;
  for (;;) {
    const args = ["graphql", "-f", `query=${THREADS_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`];
    if (after) args.push("-f", `after=${after}`);
    const res = await api(args);
    const rt = res?.data?.repository?.pullRequest?.reviewThreads;
    if (!rt) throw new Error("reviewThreads missing from the GraphQL response");
    threads.push(...rt.nodes);
    if (!rt.pageInfo.hasNextPage) break;
    after = rt.pageInfo.endCursor;
  }

  return { pr, checkRuns, statuses: combined.statuses ?? [], threads };
}

/** Create or update the single guard comment (found by marker, written by a bot). */
export async function upsertComment({ repo, number, body, api = ghJson }) {
  let existing = null;
  for (let page = 1; ; page++) {
    const list = await api([`repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`]);
    existing = list.find((c) => c.user?.type === "Bot" && c.body?.startsWith(COMMENT_MARKER)) ?? existing;
    if (list.length < 100) break;
  }
  if (existing) await api(["-X", "PATCH", `repos/${repo}/issues/comments/${existing.id}`, "-f", `body=${body}`]);
  else await api(["-X", "POST", `repos/${repo}/issues/${number}/comments`, "-f", `body=${body}`]);
}

const MUTATION = "mutation($id:ID!){ convertPullRequestToDraft(input:{pullRequestId:$id}){ pullRequest{ isDraft } } }";

const sleepFor = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Exit codes: 0 ready and green, nothing to judge (draft, closed, head moved), or
 * drafted with the comment written; 1 could not draft; 2 usage or read failure.
 * A drafted PR exits 0 on purpose: a red "Ready guard" check left on the head
 * would make tools that refuse to ready a PR while any check is red refuse it
 * forever, because only a ready_for_review event re-runs this guard.
 */
export async function main({
  env = process.env,
  api = ghJson,
  sleep = sleepFor,
  now = () => Date.now(),
  log = (m) => console.log(m),
  error = (m) => console.error(m),
} = {}) {
  const repo = env.GITHUB_REPOSITORY ?? "";
  const number = env.PR_NUMBER ?? "";
  const headSha = env.HEAD_SHA ?? "";
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^\d+$/.test(number) || !/^[0-9a-f]{40}$/.test(headSha)) {
    error("[ready-guard] usage: set GITHUB_REPOSITORY=owner/name, PR_NUMBER=<n> and HEAD_SHA=<40-hex sha>");
    return 2;
  }
  const settleMs = Number(env.SETTLE_MINUTES ?? "50") * 60_000;
  const pollMs = Number(env.POLL_SECONDS ?? "60") * 1000;
  if (!(settleMs >= 0) || !(pollMs > 0)) {
    error("[ready-guard] usage: SETTLE_MINUTES and POLL_SECONDS must be numbers");
    return 2;
  }
  const deadline = now() + settleMs;

  let state, decision;
  try {
    for (;;) {
      state = await readState({ repo, number, headSha, api });
      const { pr } = state;
      if (pr.state !== "open" || pr.draft === true || pr.head?.sha !== headSha) {
        log(`[ready-guard] nothing to judge: state=${pr.state} draft=${pr.draft} head=${pr.head?.sha}`);
        return 0;
      }
      decision = decideReadiness({ isDraft: false, headSha, checkRuns: state.checkRuns, statuses: state.statuses, threads: state.threads });
      if (decision.action === "none") {
        log(`[ready-guard] PR #${number} at ${headSha} is green, has a receipt and no open thread`);
        return 0;
      }
      if (!decision.waitable || now() >= deadline) break;
      log(`[ready-guard] waiting for: ${decision.reasons.join("; ")}`);
      await sleep(pollMs);
    }
  } catch (e) {
    error(`[ready-guard] could not read PR #${number}: ${e?.stderr || e?.message || e}`);
    return 2;
  }

  const reasons = decision.waitable
    ? decision.reasons.map((r) => `${r} (still not green after ${env.SETTLE_MINUTES ?? "50"} minutes)`)
    : decision.reasons;

  let drafted = true;
  let failure = "";
  try {
    const res = await api(["graphql", "-f", `query=${MUTATION}`, "-f", `id=${state.pr.node_id}`]);
    if (res?.data?.convertPullRequestToDraft?.pullRequest?.isDraft !== true) throw new Error(JSON.stringify(res?.errors ?? res));
  } catch (e) {
    drafted = false;
    failure = String(e?.stderr || e?.message || e).trim();
  }

  try {
    await upsertComment({ repo, number, body: guardComment({ headSha, reasons, drafted }), api });
  } catch (e) {
    error(`[ready-guard] could not write the PR comment: ${e?.stderr || e?.message || e}`);
  }

  for (const r of reasons) error(`[ready-guard] not ready: ${r}`);
  if (!drafted) {
    error(`[ready-guard] FAILED to convert PR #${number} to draft with GITHUB_TOKEN: ${failure}`);
    error("[ready-guard] the token may lack the permission convertPullRequestToDraft needs (see cli/cli#8910); the PR is still ready.");
    return 1;
  }
  error(`[ready-guard] converted PR #${number} back to draft`);
  return 0;
}
