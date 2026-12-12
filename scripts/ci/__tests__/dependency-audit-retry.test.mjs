// RA-9094: on 11 Dec 2026 the daily "Dependency audit (main)" run passed its audit
// (AUDIT_CODE=0, no advisories) and still turned main red, because one GitHub
// "504 Gateway Timeout" hit the step that updates the tracking issue and that step
// ran `gh` once under `set -euo pipefail`.
//
// This runs the workflow's own "Update the tracking issue" shell step, with a
// stand-in `gh` that can fail on demand, so what is asserted is what GitHub runs.
// DEPENDENCY_AUDIT_WORKFLOW points the same assertions at another copy of the
// workflow (used to show they fail on the version before the fix).
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const WORKFLOW = process.env.DEPENDENCY_AUDIT_WORKFLOW ?? join(ROOT, ".github", "workflows", "dependency-audit-main.yml");
const STEP = "Update the tracking issue";

/** The shell text of one named step, read by indentation (no YAML parser is a dependency here). */
function stepScript(name) {
  const lines = readFileSync(WORKFLOW, "utf8").split("\n");
  const start = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  assert.ok(start >= 0, `step "${name}" not found`);
  const run = lines.findIndex((l, i) => i > start && /^ {8}run: \|\s*$/.test(l));
  assert.ok(run > start, `step "${name}" has no run block`);
  const body = [];
  for (const l of lines.slice(run + 1)) {
    if (l.trim() !== "" && !l.startsWith(" ".repeat(10))) break;
    body.push(l.slice(10));
  }
  return body.join("\n");
}

// A stand-in for `gh`. It records every call, and fails the first FAKE_FAIL_TIMES
// calls whose arguments start with FAKE_FAIL_CMD (e.g. "issue list") with FAKE_FAIL_MSG.
const FAKE_GH = `#!/usr/bin/env bash
echo "$*" >> "$FAKE_LOG"
if [ -n "\${FAKE_FAIL_CMD:-}" ] && [[ "$*" == "$FAKE_FAIL_CMD"* ]]; then
  c="$FAKE_STATE/count"
  n=$(cat "$c" 2>/dev/null || echo 0)
  n=$((n + 1))
  echo "$n" > "$c"
  if [ "$n" -le "\${FAKE_FAIL_TIMES:-0}" ]; then
    echo "$FAKE_FAIL_MSG" >&2
    exit 1
  fi
fi
if [[ "$*" == "issue list"* ]]; then
  [ -z "\${FAKE_OPEN:-}" ] || printf '%s\\n' $FAKE_OPEN
fi
exit 0
`;

function runStep({ auditCode = "1", open = "", failCmd = "", failTimes = 0, failMsg = "" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "dep-audit-retry-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), FAKE_GH);
    chmodSync(join(bin, "gh"), 0o755);
    const state = join(dir, "state");
    mkdirSync(state);
    const temp = join(dir, "tmp");
    mkdirSync(temp);
    writeFileSync(join(temp, "audit.log"), "advisory text\n");
    const log = join(dir, "calls.log");
    writeFileSync(log, "");
    const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", stepScript(STEP)], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 60_000,
      env: {
        PATH: `${bin}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}`,
        HOME: dir,
        RUNNER_TEMP: temp,
        GH_REPO: "example/repo",
        RUN_URL: "https://github.com/example/repo/actions/runs/1",
        AUDIT_CODE: auditCode,
        AUDIT_SHA: "0123456789abcdef",
        OWNER_LOGIN: "owner",
        GH_RETRY_PAUSE: "0",
        FAKE_LOG: log,
        FAKE_STATE: state,
        FAKE_OPEN: open,
        FAKE_FAIL_CMD: failCmd,
        FAKE_FAIL_TIMES: String(failTimes),
        FAKE_FAIL_MSG: failMsg,
      },
    });
    const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
    return { status: r.status, stderr: r.stderr, calls, count: (prefix) => calls.filter((c) => c.startsWith(prefix)).length };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const GATEWAY_504 = "non-200 OK status code: 504 Gateway Timeout body: \"<!DOCTYPE html>...Unicorn...\"";

test("a clean audit survives a transient 504 while it looks for open tracking issues", () => {
  const r = runStep({ auditCode: "0", open: "7", failCmd: "issue list", failTimes: 2, failMsg: GATEWAY_504 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.count("issue list"), 3, "the list call is tried again until it works");
  assert.equal(r.count("issue close 7"), 1, "the clean audit still closes the open issue");
});

test("a failing audit still files the tracking issue after a transient 504 on create", () => {
  const r = runStep({ auditCode: "1", failCmd: "issue create", failTimes: 1, failMsg: "HTTP 502: Bad Gateway (https://api.github.com/repos/example/repo/issues)" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.count("issue create"), 2);
});

test("a persistent outage still fails the step loudly, after a bounded number of tries", () => {
  const r = runStep({ auditCode: "0", failCmd: "issue list", failTimes: 99, failMsg: GATEWAY_504 });
  assert.notEqual(r.status, 0, "an outage that never clears must not look like success");
  assert.equal(r.count("issue list"), 4, "four tries, then give up");
  assert.match(r.stderr, /504/, "the original GitHub error is still shown");
});

test("an authentication or request error is not retried", () => {
  for (const msg of ["HTTP 401: Bad credentials (https://api.github.com/graphql)", "HTTP 403: Resource not accessible by integration", "HTTP 404: Not Found", "HTTP 422: Validation Failed"]) {
    const r = runStep({ auditCode: "0", failCmd: "label create", failTimes: 99, failMsg: msg });
    assert.notEqual(r.status, 0, msg);
    assert.equal(r.count("label create"), 1, `fails fast on: ${msg}`);
    assert.ok(r.stderr.includes(msg), "the real error is shown");
  }
});

test("the happy path makes each call once and needs no retry", () => {
  const r = runStep({ auditCode: "1", open: "3 5" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.count("issue list"), 1);
  assert.equal(r.count("issue edit 3"), 1);
  assert.equal(r.count("issue close 5"), 1, "the duplicate is still closed");
});
