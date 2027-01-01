#!/usr/bin/env node
/**
 * Live check after a Margot release (PRs #2893 / #2894). Runs against a
 * deployed site, not the repo, so "merged" is never mistaken for "working".
 *
 *   node scripts/verify-margot-live.mjs --sha <40-char merge SHA> [--base https://restoreassist.app]
 *   node scripts/verify-margot-live.mjs --self-test
 *
 * Checks, each PASS or FAIL with the observed value:
 *   1. /api/health reports the expected deploymentSha (the merge is live).
 *   2. POST /api/live-teacher/live-token with no session -> 401 (route deployed and gated).
 *   3. POST /api/live-teacher/turn with no session -> 401.
 * Exit 0 only when all pass. Signed-in checks (a Gemini-only and an
 * OpenRouter-only test workspace each get an answer) need test accounts and
 * stay manual; the script prints them as NOT RUN, never as passed.
 */

import { createServer } from "node:http";

const TIMEOUT_MS = 15_000;

async function fetchStatus(url, init) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  let body = null;
  try {
    body = await res.json();
  } catch {
    /* non-JSON body: status alone is evidence */
  }
  return { status: res.status, body };
}

export async function verify(base, expectedSha) {
  const results = [];
  const add = (name, pass, observed) => results.push({ name, pass, observed });

  try {
    const h = await fetchStatus(`${base}/api/health`);
    const sha = h.body?.deploymentSha ?? null;
    add(
      "health reports the merge SHA",
      Boolean(expectedSha) && sha === expectedSha,
      `status ${h.status}, deploymentSha ${sha}`,
    );
  } catch (err) {
    add("health reports the merge SHA", false, `request failed: ${err.name}`);
  }

  for (const path of ["/api/live-teacher/live-token", "/api/live-teacher/turn"]) {
    try {
      const r = await fetchStatus(`${base}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      add(`${path} is deployed and refuses anonymous callers`, r.status === 401, `status ${r.status}`);
    } catch (err) {
      add(`${path} is deployed and refuses anonymous callers`, false, `request failed: ${err.name}`);
    }
  }
  return results;
}

function print(results) {
  for (const r of results) console.log(`${r.pass ? "PASS" : "FAIL"}  ${r.name} (${r.observed})`);
  console.log("NOT RUN  Gemini-only test workspace gets a Live Teacher answer (needs a test account)");
  console.log("NOT RUN  OpenRouter-only test workspace gets a Live Teacher answer (needs a test account)");
  const failed = results.filter((r) => !r.pass).length;
  console.log(`${results.length - failed} of ${results.length} automated checks passed`);
  return failed === 0;
}

async function selfTest() {
  const sha = "a".repeat(40);
  const serve = (handler) =>
    new Promise((resolve) => {
      const s = createServer(handler).listen(0, "127.0.0.1", () =>
        resolve({ s, base: `http://127.0.0.1:${s.address().port}` }),
      );
    });
  const json = (res, status, body) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const good = await serve((req, res) =>
    req.url === "/api/health" ? json(res, 200, { deploymentSha: sha }) : json(res, 401, {}),
  );
  const stale = await serve((req, res) =>
    req.url === "/api/health" ? json(res, 200, { deploymentSha: "b".repeat(40) }) : json(res, 404, {}),
  );
  try {
    const ok = (await verify(good.base, sha)).every((r) => r.pass);
    const bad = await verify(stale.base, sha);
    const caught = bad.filter((r) => !r.pass).length === 3;
    if (ok && caught) {
      console.log("self-test ok: passes a live deploy, fails a stale SHA and missing routes");
      return true;
    }
    console.log(`SELF-TEST FAILED: good=${ok} staleCaught=${caught}`);
    return false;
  } finally {
    good.s.close();
    stale.s.close();
  }
}

const args = process.argv.slice(2);
if (args.includes("--self-test")) {
  process.exit((await selfTest()) ? 0 : 1);
} else {
  const sha = args[args.indexOf("--sha") + 1];
  const base = args.includes("--base") ? args[args.indexOf("--base") + 1] : "https://restoreassist.app";
  if (!args.includes("--sha") || !/^[0-9a-f]{40}$/.test(sha ?? "")) {
    console.error("usage: node scripts/verify-margot-live.mjs --sha <40-char merge SHA> [--base URL]");
    process.exit(2);
  }
  process.exit(print(await verify(base.replace(/\/$/, ""), sha)) ? 0 : 1);
}
