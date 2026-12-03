// Guard for .github/workflows/purge-edge-cache.yml. The workflow is the control
// that runs the purge; these assertions pin the parts that make it safe.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";

const text = readFileSync(new URL("../../../.github/workflows/purge-edge-cache.yml", import.meta.url), "utf8");
const wf = parse(text);
const job = wf.jobs.purge;
const steps = job.steps;

test("follows only a successful push-to-main production build, or a manual run on main", () => {
  assert.deepEqual(wf.on.workflow_run.workflows, ["Build production image"]);
  assert.deepEqual(wf.on.workflow_run.types, ["completed"]);
  assert.deepEqual(wf.on.workflow_run.branches, ["main"]);
  assert.ok("workflow_dispatch" in wf.on);
  assert.deepEqual(Object.keys(wf.on).sort(), ["workflow_dispatch", "workflow_run"]);
  for (const clause of [
    "github.ref == 'refs/heads/main'",
    "github.event.workflow_run.conclusion == 'success'",
    "github.event.workflow_run.event == 'push'",
    "github.event.workflow_run.head_branch == 'main'",
  ]) {
    assert.ok(job.if.includes(clause), clause);
  }
});

test("the build workflow name it follows is the real one", () => {
  const build = parse(readFileSync(new URL("../../../.github/workflows/build-production-image.yml", import.meta.url), "utf8"));
  assert.equal(build.name, wf.on.workflow_run.workflows[0]);
});

test("read-only token, production environment, newest-only concurrency", () => {
  assert.deepEqual(wf.permissions, { contents: "read" });
  assert.equal(job.permissions, undefined);
  assert.equal(job.environment.name, "production");
  assert.deepEqual(wf.concurrency, { group: "edge-cache-purge", "cancel-in-progress": true });
});

test("actions are pinned to full SHAs and checkout keeps no credential", () => {
  for (const step of steps.filter((s) => s.uses)) {
    assert.match(step.uses, /^actions\/(checkout|setup-node)@[0-9a-f]{40}$/);
  }
  const checkout = steps.find((s) => s.uses?.startsWith("actions/checkout@"));
  assert.equal(checkout.with["persist-credentials"], false);
  assert.equal(
    checkout.with.ref,
    "${{ github.event.workflow_run.head_sha || github.sha }}",
    "the script must come from the built commit, never the moving head of main",
  );
});

test("the Cloudflare token and zone reach only the purge step, which passes the build SHA", () => {
  const withToken = steps.filter((s) => JSON.stringify(s).includes("CLOUDFLARE_API_TOKEN"));
  assert.equal(withToken.length, 1);
  const purge = withToken[0];
  assert.equal(purge.env.CLOUDFLARE_API_TOKEN, "${{ secrets.CLOUDFLARE_API_TOKEN }}");
  assert.equal(purge.env.CLOUDFLARE_ZONE_ID, "${{ vars.CLOUDFLARE_ZONE_ID }}");
  assert.equal(purge.env.BUILD_SHA, "${{ github.event.workflow_run.head_sha || github.sha }}");
  assert.equal(purge.run, 'node scripts/ci/purge-edge-cache.mjs --sha "$BUILD_SHA"');
  assert.equal(steps.at(-1), purge);
});
