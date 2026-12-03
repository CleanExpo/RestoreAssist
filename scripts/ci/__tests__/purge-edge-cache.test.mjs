// Guard for scripts/ci/lib/purge-edge-cache.mjs. No network: every call goes to
// a fake fetch that answers by URL, so each refusal is planted on purpose.
import assert from "node:assert/strict";
import test from "node:test";

import { CLOUDFLARE_API, HEALTH_URL, PRODUCTION_ORIGIN, main, staleReason } from "../lib/purge-edge-cache.mjs";

const SHA = "c771b0404c9a28311ddab072d0ea908022c92605";
const OTHER = "1cd146f2acc95aabcd6e265575135629aa7cf18c";
const ZONE = "0123456789abcdef0123456789abcdef";
const TOKEN = "test-token-not-real-0001";
const ENV = { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ZONE_ID: ZONE };

function json(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    json: async () => body,
  };
}

// health: list of deploymentSha values returned in order (last one repeats).
function harness({ health = [SHA], purge = json(200, { success: true, errors: [], result: { id: "r1" } }), edge = [{ "cf-cache-status": "MISS", age: "0" }] } = {}) {
  const calls = [];
  let h = 0;
  let e = 0;
  const fetch = async (url, init = {}) => {
    calls.push({ url, init });
    if (url.startsWith(HEALTH_URL)) {
      const value = health[Math.min(h, health.length - 1)];
      h += 1;
      return value instanceof Error ? Promise.reject(value) : json(200, { status: "ok", deploymentSha: value });
    }
    if (url.startsWith(CLOUDFLARE_API)) return purge;
    if (url === `${PRODUCTION_ORIGIN}/`) {
      const headers = edge[Math.min(e, edge.length - 1)];
      e += 1;
      return json(200, null, headers);
    }
    throw new Error(`unexpected url ${url}`);
  };
  let clock = 0;
  const out = [];
  const deps = {
    fetch,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    log: (l) => out.push(`LOG ${l}`),
    error: (l) => out.push(`ERR ${l}`),
  };
  return { deps, calls, out };
}

const purgeCalls = (calls) => calls.filter((c) => c.url.startsWith(CLOUDFLARE_API));

test("happy path: waits for the SHA, purges everything once, confirms a fresh edge copy", async () => {
  const h = harness({ health: [OTHER, OTHER, SHA] });
  assert.equal(await main(["--sha", SHA], ENV, h.deps), 0);
  const purges = purgeCalls(h.calls);
  assert.equal(purges.length, 1);
  assert.equal(purges[0].url, `${CLOUDFLARE_API}/zones/${ZONE}/purge_cache`);
  assert.equal(purges[0].init.method, "POST");
  assert.equal(purges[0].init.headers.authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(JSON.parse(purges[0].init.body), { purge_everything: true });
  // Purge happens only after the health check reported the SHA.
  const firstPurge = h.calls.findIndex((c) => c.url.startsWith(CLOUDFLARE_API));
  const lastHealth = h.calls.map((c) => c.url.startsWith(HEALTH_URL)).lastIndexOf(true);
  assert.ok(lastHealth < firstPurge);
  assert.match(h.out.join("\n"), /PURGED: https:\/\/restoreassist\.app serves c771b04/);
});

test("usage: a missing, short or uppercase --sha is refused before any network call", async () => {
  for (const argv of [[], ["--sha"], ["--sha", "abc123"], ["--sha", SHA.toUpperCase()], ["--sha", SHA, "--host", "x"]]) {
    const h = harness();
    assert.equal(await main(argv, ENV, h.deps), 1, JSON.stringify(argv));
    assert.equal(h.calls.length, 0);
    assert.match(h.out.join("\n"), /usage: purge-edge-cache\.mjs/);
  }
});

test("missing token or zone is NOT PURGED with exit 2, never a pass, and makes no call", async () => {
  for (const env of [{}, { CLOUDFLARE_API_TOKEN: TOKEN }, { CLOUDFLARE_ZONE_ID: ZONE }, { CLOUDFLARE_API_TOKEN: " ", CLOUDFLARE_ZONE_ID: ZONE }]) {
    const h = harness();
    assert.equal(await main(["--sha", SHA], env, h.deps), 2);
    assert.equal(h.calls.length, 0);
    assert.match(h.out.join("\n"), /NOT PURGED: .*not set/);
  }
});

test("a malformed zone id is NOT PURGED", async () => {
  const h = harness();
  assert.equal(await main(["--sha", SHA], { ...ENV, CLOUDFLARE_ZONE_ID: "../zones/other" }, h.deps), 2);
  assert.equal(h.calls.length, 0);
});

test("overtaken build: production serves another commit at the deadline, so it purges anyway and stays red", async () => {
  // Out-of-order completion: an older build's run arrives last, cancels the newer run's purge,
  // and waits for a commit production never serves. The live (newer) build must still be purged.
  const h = harness({ health: [OTHER] });
  assert.equal(await main(["--sha", SHA, "--timeout-seconds", "60"], ENV, h.deps), 1);
  assert.equal(purgeCalls(h.calls).length, 1);
  const out = h.out.join("\n");
  assert.match(out, /did not report c771b04.* within 60s; it serves 1cd146f.*purged anyway/);
  assert.doesNotMatch(out, /(^|[^T] )PURGED:/m);
});

test("production unreadable until the deadline purges nothing", async () => {
  for (const health of [[new Error("ECONNRESET")], ["absent-not-a-sha"]]) {
    const h = harness({ health });
    assert.equal(await main(["--sha", SHA, "--timeout-seconds", "60"], ENV, h.deps), 1);
    assert.equal(purgeCalls(h.calls).length, 0, JSON.stringify(String(health[0])));
    assert.match(h.out.join("\n"), /did not report c771b04.* within 60s .*nothing was purged/);
  }
});

test("an unreachable health endpoint is waited on, not treated as a match", async () => {
  const h = harness({ health: [new Error("ECONNRESET"), SHA] });
  assert.equal(await main(["--sha", SHA], ENV, h.deps), 0);
  assert.match(h.out.join("\n"), /deploymentSha is error ECONNRESET/);
});

test("Cloudflare HTTP 200 with success:false fails", async () => {
  const h = harness({ purge: json(200, { success: false, errors: [{ code: 1134, message: "rate limit" }] }) });
  assert.equal(await main(["--sha", SHA], ENV, h.deps), 1);
  assert.match(h.out.join("\n"), /purge refused: HTTP 200, success=false, 1134 rate limit/);
});

test("Cloudflare HTTP 403 fails even if the body claims success", async () => {
  const h = harness({ purge: json(403, { success: true }) });
  assert.equal(await main(["--sha", SHA], ENV, h.deps), 1);
});

test("an edge copy that is still an old HIT fails after retries", async () => {
  const h = harness({ edge: [{ "cf-cache-status": "HIT", age: "34000" }] });
  assert.equal(await main(["--sha", SHA], ENV, h.deps), 1);
  assert.match(h.out.join("\n"), /purge not confirmed: Cloudflare still serves a copy 34000s old/);
  assert.equal(h.calls.filter((c) => c.url === `${PRODUCTION_ORIGIN}/`).length, 3);
});

test("a missing cf-cache-status header is a failure, not a pass", async () => {
  const h = harness({ edge: [{}] });
  assert.equal(await main(["--sha", SHA], ENV, h.deps), 1);
  assert.match(h.out.join("\n"), /no cf-cache-status header/);
});

test("a fresh HIT refilled after the purge passes", async () => {
  const h = harness({ edge: [{ "cf-cache-status": "HIT", age: "4" }] });
  assert.equal(await main(["--sha", SHA], ENV, h.deps), 0);
});

test("freshness is an allow-list: an error page, STALE, UPDATING, an unknown state or an unreadable age never pass", () => {
  const bad = [
    [503, { "cf-cache-status": "DYNAMIC" }],
    [404, { "cf-cache-status": "MISS" }],
    [200, { "cf-cache-status": "STALE", age: "0" }],
    [200, { "cf-cache-status": "UPDATING" }],
    [200, { "cf-cache-status": "SOMETHING-NEW" }],
    [200, { "cf-cache-status": "HIT", age: "abc" }],
    [200, { "cf-cache-status": "HIT" }],
    [200, { "cf-cache-status": "HIT", age: "121" }],
    [200, { "cf-cache-status": "" }],
  ];
  for (const [status, headers] of bad) {
    assert.notEqual(staleReason(json(status, null, headers)), "", `${status} ${JSON.stringify(headers)}`);
  }
  const good = [
    [200, { "cf-cache-status": "MISS", age: "0" }],
    [200, { "cf-cache-status": "miss" }],
    [200, { "cf-cache-status": "DYNAMIC" }],
    [200, { "cf-cache-status": "EXPIRED" }],
    [200, { "cf-cache-status": "BYPASS" }],
    [200, { "cf-cache-status": "REVALIDATED" }],
    [200, { "cf-cache-status": "HIT", age: "120" }],
  ];
  for (const [status, headers] of good) {
    assert.equal(staleReason(json(status, null, headers)), "", `${status} ${JSON.stringify(headers)}`);
  }
});

test("a 503 homepage after the purge fails the run instead of printing PURGED", async () => {
  const h = harness();
  const inner = h.deps.fetch;
  h.deps.fetch = async (url, init) =>
    url === `${PRODUCTION_ORIGIN}/` ? (await inner(url, init), json(503, null, { "cf-cache-status": "DYNAMIC" })) : inner(url, init);
  assert.equal(await main(["--sha", SHA], ENV, h.deps), 1);
  assert.match(h.out.join("\n"), /purge not confirmed: the homepage answered HTTP 503/);
  assert.doesNotMatch(h.out.join("\n"), /PURGED:/);
});

test("the token never appears in any output line", async () => {
  for (const opts of [{}, { purge: json(401, { success: false, errors: [{ code: 10000, message: "Authentication error" }] }) }]) {
    const h = harness(opts);
    await main(["--sha", SHA], ENV, h.deps);
    assert.ok(!h.out.join("\n").includes(TOKEN));
  }
});
