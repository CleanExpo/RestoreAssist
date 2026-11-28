// Self-tests for the section stress runner. Each planted fault must turn the verdict red;
// the healthy control must stay green. Run: node --test scripts/test-programme/__tests__/
import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { startFaultProxy } from "../lib/fault-proxy.mjs";
import { assertLocalTarget, fillPath, percentile, runScenario } from "../lib/stress.mjs";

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
  assert.equal(assertLocalTarget("http://127.0.0.1:3100/x"), "http://127.0.0.1:3100");
  assert.equal(assertLocalTarget("http://localhost:3000"), "http://localhost:3000");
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
