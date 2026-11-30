// Self-tests for the section stress runner. Each planted fault must turn the verdict red;
// the healthy control must stay green. Run: node --test scripts/test-programme/__tests__/
import assert from "node:assert/strict";
import http from "node:http";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startFaultProxy } from "../lib/fault-proxy.mjs";
import { assertLocalTarget, fillPath, localFetch, percentile, runScenario, validateEndpoints, validateLoad } from "../lib/stress.mjs";

function server(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, "127.0.0.1", () => resolve({ origin: `http://127.0.0.1:${s.address().port}`, close: () => new Promise((r) => s.close(() => r())) }));
  });
}

// A wide gap between the healthy control (a few ms) and the planted delays (1000 ms), so a
// busy machine cannot flip either verdict (observed once at 150 ms during a stress run).
const thresholds = { p95Ms: 500, maxErrorRate: 0.01 };
const ok = (_req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end("{}");
};

test("healthy server passes (control)", async () => {
  const s = await server(ok);
  try {
    const r = await runScenario({ origin: s.origin, endpoints: [{ url: "/a", expect: [200] }], concurrency: 4, durationMs: 400, thresholds });
    assert.equal(r.pass, true, JSON.stringify(r.failures));
    assert.ok(r.requests > 10, `only ${r.requests} requests`);
    assert.equal(r.wrong, 0);
  } finally {
    await s.close();
  }
});

test("planted slow server fails the p95 threshold", async () => {
  const s = await server((req, res) => setTimeout(() => ok(req, res), 1000));
  try {
    const r = await runScenario({ origin: s.origin, endpoints: [{ url: "/a", expect: [200] }], concurrency: 4, durationMs: 1500, thresholds });
    assert.equal(r.pass, false);
    assert.match(r.failures.join(";"), /p95/);
  } finally {
    await s.close();
  }
});

test("planted erroring server fails the wrong-answer threshold", async () => {
  let n = 0;
  const s = await server((req, res) => {
    if (n++ % 10 === 0) {
      res.writeHead(500);
      return res.end();
    }
    ok(req, res);
  });
  try {
    const r = await runScenario({ origin: s.origin, endpoints: [{ url: "/a", expect: [200] }], concurrency: 4, durationMs: 400, thresholds });
    assert.equal(r.pass, false);
    assert.match(r.failures.join(";"), /wrong answers/);
  } finally {
    await s.close();
  }
});

test("a request that times out counts as a wrong answer, not as a slow pass", async () => {
  const held = [];
  const s = await server((_req, res) => held.push(res)); // never answers
  try {
    const r = await runScenario({ origin: s.origin, endpoints: [{ url: "/a", expect: [200] }], concurrency: 2, durationMs: 400, thresholds: { p95Ms: 60_000, maxErrorRate: 0.01 }, timeoutMs: 150 });
    assert.equal(r.pass, false);
    assert.ok(r.wrong > 0, `timed-out requests were not counted wrong: ${JSON.stringify(r.statusCounts)}`);
    assert.match(r.failures.join(";"), /wrong answers/);
  } finally {
    for (const res of held) res.destroy();
    await s.close();
  }
});

test("a scenario with no endpoints is refused, not reported as a pass", async () => {
  await assert.rejects(runScenario({ origin: "http://127.0.0.1:1", endpoints: [], concurrency: 1, durationMs: 10, thresholds }), /no endpoints/);
});

test("an unexpected status counts as a wrong answer even when fast", async () => {
  const s = await server((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  try {
    const r = await runScenario({ origin: s.origin, endpoints: [{ url: "/a", expect: [200] }], concurrency: 2, durationMs: 200, thresholds });
    assert.equal(r.pass, false);
    assert.equal(r.wrong, r.requests);
  } finally {
    await s.close();
  }
});

test("fault proxy plants delay on matching paths only, through to a healthy server", async () => {
  const s = await server(ok);
  const p = await startFaultProxy({ target: s.origin, match: /^\/slow/, delayMs: 1000 });
  try {
    const slow = await runScenario({ origin: p.url, endpoints: [{ url: "/slow", expect: [200] }], concurrency: 2, durationMs: 1500, thresholds });
    const fast = await runScenario({ origin: p.url, endpoints: [{ url: "/fast", expect: [200] }], concurrency: 2, durationMs: 300, thresholds });
    assert.equal(slow.pass, false, "planted delay must fail");
    assert.equal(fast.pass, true, `unplanted path must pass: ${fast.failures}`);
  } finally {
    await p.close();
    await s.close();
  }
});

test("production and non-local targets are refused", () => {
  assert.throws(() => assertLocalTarget("https://restoreassist.app"), /production/);
  assert.throws(() => assertLocalTarget("https://www.restoreassist.app"), /production/);
  assert.throws(() => assertLocalTarget("https://staging.example.com"), /non-local/);
  assert.throws(() => assertLocalTarget("http://localhost.evil.com:3000"), /non-local/);
  assert.throws(() => assertLocalTarget("ftp://localhost"), /protocol/);
  assert.throws(() => assertLocalTarget("http://localhost@evil.example:3000"), /non-local/);
  assert.throws(() => assertLocalTarget("http://localhost.:3000"), /non-local/);
  assert.throws(() => assertLocalTarget("http://[::ffff:8.8.8.8]:3000"), /non-local/);
  assert.equal(assertLocalTarget("http://127.0.0.1:3100/x"), "http://127.0.0.1:3100");
  assert.equal(assertLocalTarget("http://localhost:3000"), "http://localhost:3000");
  assert.equal(assertLocalTarget("http://[::1]:3000"), "http://[::1]:3000");
});

test("localFetch refuses a non-local origin before sending anything", () => {
  // A stub, so even a broken localFetch (a mutant) sends nothing off this machine.
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url) => {
    sent.push(String(url));
    return Promise.resolve(new Response("stub"));
  };
  try {
    assert.throws(() => localFetch("https://restoreassist.app", "/api/health"), /production/);
    assert.throws(() => localFetch("http://localhost@evil.example", "/"), /non-local/);
    assert.deepEqual(sent, []);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("localFetch refuses a path that would change the host, before sending anything", () => {
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url) => {
    sent.push(String(url));
    return Promise.resolve(new Response("stub"));
  };
  try {
    // Codex discovery repro: "http://127.0.0.1:3100" + "@evil.example/path" parses with host evil.example.
    assert.throws(() => localFetch("http://127.0.0.1:3100", "@evil.example/path"), /single "\/"/);
    assert.throws(() => localFetch("http://127.0.0.1:3100", "//evil.example/path"), /single "\/"/);
    assert.throws(() => localFetch("http://127.0.0.1:3100", ".evil.example/path"), /single "\/"/);
    assert.throws(() => localFetch("http://127.0.0.1:3100", ""), /single "\/"/);
    assert.deepEqual(sent, [], "nothing may be sent for a refused path");
    localFetch("http://127.0.0.1:3100", "/api/health");
    assert.deepEqual(sent, ["http://127.0.0.1:3100/api/health"], "a plain path is sent to the local origin (control)");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a NaN, infinite or out-of-range load or threshold is refused before any request", async () => {
  // Codex discovery repro: maxErrorRate NaN let 257/257 wrong answers pass, because x > NaN is false.
  const s = await server((_req, res) => {
    res.writeHead(500);
    res.end();
  });
  const ep = [{ url: "/a", expect: [200] }];
  try {
    for (const bad of [
      { thresholds: { p95Ms: 500, maxErrorRate: NaN } },
      { thresholds: { p95Ms: NaN, maxErrorRate: 0.01 } },
      { thresholds: { p95Ms: 500, maxErrorRate: 1.5 } },
      { thresholds: { p95Ms: Infinity, maxErrorRate: 0.01 } },
      { concurrency: 0 },
      { durationMs: NaN },
    ]) {
      await assert.rejects(runScenario({ origin: s.origin, endpoints: ep, concurrency: 2, durationMs: 200, thresholds, ...bad }), /invalid load or threshold/, JSON.stringify(bad));
    }
    assert.throws(() => validateLoad({ concurrency: 10, durationMs: 20_000, thresholds: { p95Ms: 1500, maxErrorRate: NaN } }), /max error rate/);
    assert.doesNotThrow(() => validateLoad({ concurrency: 10, durationMs: 20_000, thresholds: { p95Ms: 1500, maxErrorRate: 0.01 } }));
  } finally {
    await s.close();
  }
});

test("planted: a declared limiter that answers only 429 fails (no expected answer at all)", async () => {
  // Codex discovery repro: every answer 429 scored 0 wrong, 145 throttled, pass true.
  const s = await server((_req, res) => {
    res.writeHead(429);
    res.end();
  });
  try {
    const r = await runScenario({ origin: s.origin, endpoints: [{ url: "/limited", expect: [200], rateLimit: { max: 5, windowS: 60 } }], concurrency: 1, durationMs: 200, thresholds });
    assert.equal(r.pass, false, "an endpoint that never answers 200 cannot pass");
    assert.match(r.failures.join(";"), /never gave an expected answer/);
  } finally {
    await s.close();
  }
});

test("planted: two declarations of one URL are refused, so one cannot pass on the other's answers", async () => {
  // Codex discovery repro at 638a23052: 99 entries for /same expecting 200 and one expecting 201,
  // against a server that always answers 200, gave pass=true; the 201 entry never got its answer.
  const s = await server(ok);
  try {
    const endpoints = [{ url: "/same", expect: [200] }, { url: "/same", expect: [201] }];
    await assert.rejects(
      runScenario({ origin: s.origin, endpoints, concurrency: 1, durationMs: 100, thresholds: { p95Ms: 500, maxErrorRate: 1 } }),
      /declared more than once/,
    );
  } finally {
    await s.close();
  }
});

test("planted: an endpoint with no usable expect list is refused before any request", async () => {
  let hits = 0;
  const s = await server((req, res) => {
    hits++;
    ok(req, res);
  });
  try {
    for (const bad of [[], undefined, ["200"], [200.5], "200"]) {
      await assert.rejects(
        runScenario({ origin: s.origin, endpoints: [{ url: "/a", expect: bad }], concurrency: 1, durationMs: 50, thresholds }),
        /expect list/,
        JSON.stringify(bad),
      );
    }
    assert.equal(hits, 0, "a refused scenario must send nothing");
  } finally {
    await s.close();
  }
});

test("planted: an endpoint declaration outside the exact contract is refused before any request", async () => {
  // Codex discovery at 6d65cf9c4: expect [429] with no rateLimit passed on 429 alone, and a
  // rateLimit with no max (or NaN window) switched the limiter check off.
  let hits = 0;
  const s = await server((req, res) => {
    hits++;
    ok(req, res);
  });
  try {
    const bad = [
      { url: "/x", expect: [429] },
      { url: "/x", expect: [200, 429], rateLimit: { max: 5, windowS: 60 } },
      { url: "/x", expect: [200], rateLimit: { windowS: 60 } },
      { url: "/x", expect: [200], rateLimit: { max: 0, windowS: 60 } },
      { url: "/x", expect: [200], rateLimit: { max: 5, windowS: Number.NaN } },
      { url: "/x", expect: [200], rateLimit: { max: 5, windowS: 60, burst: 2 } },
      { url: "/x", expect: [200], ratelimit: { max: 5, windowS: 60 } },
      { url: "/x", expect: [200], headers: { cookie: 1 } },
    ];
    for (const e of bad) {
      await assert.rejects(
        runScenario({ origin: s.origin, endpoints: [e], concurrency: 1, durationMs: 50, thresholds }),
        /stress: \/x /,
        JSON.stringify(e),
      );
    }
    assert.equal(hits, 0, "a refused scenario must send nothing");
  } finally {
    await s.close();
  }
});

test("the endpoint shape the CLI builds is accepted (control)", () => {
  validateEndpoints([
    { url: "/a", expect: [200], rateLimit: undefined, headers: { "x-forwarded-for": "198.18.0.1" } },
    { url: "/b", expect: [400, 404], rateLimit: { max: 60, windowS: 900 }, headers: {} },
  ]);
});

test("each endpoint needs its own expected answer: a broken one fails beside a healthy one", async () => {
  // maxErrorRate 1 so only the per-endpoint evidence rule can fail this run.
  const s = await server((req, res) => (req.url === "/broken" ? (res.writeHead(500), res.end()) : ok(req, res)));
  try {
    const r = await runScenario({
      origin: s.origin,
      endpoints: [{ url: "/a", expect: [200] }, { url: "/broken", expect: [200] }],
      concurrency: 2,
      durationMs: 200,
      thresholds: { p95Ms: 500, maxErrorRate: 1 },
    });
    assert.equal(r.pass, false);
    assert.deepEqual(r.failures, ["/broken never gave an expected answer (200)"]);
  } finally {
    await s.close();
  }
});

test("a fault proxy that would plant nothing is refused", async () => {
  // If a broken proxy starts anyway, close it, so the failure is reported instead of the
  // open server keeping the test process alive.
  const refused = async (opts, why) => {
    let started = null;
    try {
      started = await startFaultProxy({ target: "http://127.0.0.1:1", match: /x/, ...opts });
    } catch (err) {
      assert.match(err.message, why);
      return;
    }
    await started.close();
    assert.fail(`proxy started for ${JSON.stringify(opts)}; it must refuse a fault that plants nothing`);
  };
  await refused({ delayMs: NaN }, /plants nothing/);
  await refused({}, /neither a delay nor a status/);
  await refused({ status: 42 }, /plants nothing/);
});

test("localFetch never follows a redirect, so a local server cannot bounce a request elsewhere", async () => {
  let hits = 0;
  const elsewhere = await server((_req, res) => {
    hits += 1;
    res.end("followed");
  });
  const bouncer = await server((_req, res) => {
    res.writeHead(302, { location: `${elsewhere.origin}/` });
    res.end();
  });
  try {
    const res = await localFetch(bouncer.origin, "/api/test/sign-in-as", { method: "POST" });
    assert.equal(res.status, 302);
    assert.equal(hits, 0, "the redirect target must not be contacted");
  } finally {
    await bouncer.close();
    await elsewhere.close();
  }
});

test("every request the stress tool sends goes through localFetch (no other raw fetch)", () => {
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const files = [...readdirSync(dir).map((f) => path.join(dir, f)), ...readdirSync(path.join(dir, "lib")).map((f) => path.join(dir, "lib", f))]
    .filter((f) => f.endsWith(".mjs"));
  assert.ok(files.length >= 6, `expected the tool's files, found ${files.length}`);
  const raw = [];
  for (const f of files) {
    readFileSync(f, "utf8").split("\n").forEach((line, i) => {
      const theOneInsideLocalFetch = f.endsWith(path.join("lib", "stress.mjs")) && /^\s*return fetch\(url, \{ \.\.\.init, redirect: "manual" \}\);$/.test(line);
      if (/\bfetch\(/.test(line) && !/localFetch\(/.test(line) && !theOneInsideLocalFetch) raw.push(`${path.basename(f)}:${i + 1}`);
    });
  }
  assert.deepEqual(raw, [], "a raw fetch() bypasses the local-target check and the no-redirect rule");
});

test("path placeholders are filled, and a missing one is an error", () => {
  assert.equal(fillPath("/api/inspections/{inspectionId}/photos", { inspectionId: "a b" }), "/api/inspections/a%20b/photos");
  assert.throws(() => fillPath("/api/inspections/{inspectionId}", {}), /inspectionId/);
});

test("percentile picks the nearest-rank value", () => {
  const xs = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.equal(percentile(xs, 95), 95);
  assert.equal(percentile(xs, 50), 50);
  assert.equal(percentile([], 95), null);
});

// A server whose /limited path answers 429 once `allow` calls have been served.
function limitedServer(allow) {
  let served = 0;
  return server((req, res) => {
    if (req.url === "/limited" && served >= allow) {
      res.writeHead(429);
      return res.end();
    }
    if (req.url === "/limited") served++;
    ok(req, res);
  });
}

test("declared limiter: its 429 answers are throttled, not wrong (control)", async () => {
  const s = await limitedServer(5);
  try {
    const r = await runScenario({ origin: s.origin, endpoints: [{ url: "/limited", expect: [200], rateLimit: { max: 5, windowS: 60 } }], concurrency: 4, durationMs: 300, thresholds });
    assert.equal(r.pass, true, JSON.stringify(r.failures));
    assert.equal(r.wrong, 0);
    assert.ok(r.throttled > 0, "the limiter never fired");
    assert.equal(r.limiters[0].served, 5);
  } finally {
    await s.close();
  }
});

test("planted: 429 from an endpoint with no declared limit is a wrong answer", async () => {
  const s = await limitedServer(5);
  try {
    const r = await runScenario({ origin: s.origin, endpoints: [{ url: "/limited", expect: [200] }], concurrency: 4, durationMs: 300, thresholds });
    assert.equal(r.pass, false);
    assert.match(r.failures.join(";"), /wrong answers/);
  } finally {
    await s.close();
  }
});

test("planted leaky limiter: more answers served than the declared limit fails", async () => {
  const s = await limitedServer(9);
  try {
    const r = await runScenario({ origin: s.origin, endpoints: [{ url: "/limited", expect: [200], rateLimit: { max: 5, windowS: 60 } }], concurrency: 4, durationMs: 300, thresholds });
    assert.equal(r.pass, false);
    assert.match(r.failures.join(";"), /limiter on \/limited let 9 answers through/);
  } finally {
    await s.close();
  }
});
