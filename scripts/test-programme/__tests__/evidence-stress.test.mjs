// RA-8691: a stress run passes only on answers it measured. Each planted case below must
// turn the verdict red, and each control must stay green.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as stress from "../lib/stress.mjs";

const { runScenario, validateLoad } = stress;
const thresholds = { p95Ms: 1500, maxErrorRate: 0.05 };

/** Serves statusFor(url, nthRequestForThatUrl); resolves to { origin, close }. */
function serve(statusFor) {
  const seen = {};
  const server = http.createServer((req, res) => {
    seen[req.url] = (seen[req.url] ?? 0) + 1;
    res.statusCode = statusFor(req.url, seen[req.url]);
    res.end();
  });
  return new Promise((ok) =>
    server.listen(0, "127.0.0.1", () =>
      ok({
        origin: `http://127.0.0.1:${server.address().port}`,
        close: () => {
          server.closeAllConnections();
          server.close();
        },
      }),
    ),
  );
}

async function scenario(statusFor, endpoints) {
  const s = await serve(statusFor);
  try {
    return await runScenario({ origin: s.origin, endpoints, concurrency: 1, durationMs: 250, thresholds });
  } finally {
    s.close();
  }
}
const plain = [{ url: "/a", expect: [200] }];
const limited = (max, windowS = 60) => [{ url: "/l", expect: [200], rateLimit: { max, windowS } }];
const failuresOf = (r) => r.failures.join("; ");

test("stress: a healthy run and a working limiter pass (control)", async () => {
  const healthy = await scenario(() => 200, plain);
  assert.equal(healthy.pass, true, failuresOf(healthy));
  const held = await scenario((_u, n) => (n <= 5 ? 200 : 429), limited(5));
  assert.equal(held.pass, true, failuresOf(held));
});

test("stress: an expected answer in the warm-up alone is not a measured success", async () => {
  const r = await scenario((_u, n) => (n === 1 ? 200 : 429), limited(1));
  assert.equal(r.pass, false);
  assert.match(failuresOf(r), /\/l never gave an expected answer/);
});

test("stress: an error-rate limit above the ceiling is refused", () => {
  const load = (maxErrorRate) => ({ concurrency: 1, durationMs: 100, thresholds: { p95Ms: 500, maxErrorRate } });
  for (const rate of [1, 0.5, 0.06]) assert.throws(() => validateLoad(load(rate)), /max error rate/, String(rate));
  assert.equal(stress.MAX_ERROR_RATE_CEILING, 0.05);
  assert.doesNotThrow(() => validateLoad(load(0.05)));
});

test("stress: a healthy endpoint cannot hide a failing one", async () => {
  // /b is wrong once in 12: about 8% on its own, about 4% pooled with /a.
  const r = await scenario((u, n) => (u === "/b" && n % 12 === 0 ? 500 : 200), [...plain, { url: "/b", expect: [200] }]);
  assert.equal(r.pass, false);
  assert.match(failuresOf(r), /\/b wrong answers/);
});

test("stress: throttled answers do not dilute the error rate", async () => {
  const r = await scenario((_u, n) => (n === 3 ? 500 : n <= 5 ? 200 : 429), limited(5));
  assert.equal(r.pass, false);
  assert.match(failuresOf(r), /\/l wrong answers 25\.00%/);
});

test("stress: a slow endpoint cannot hide behind fast ones in a pooled p95", async () => {
  const server = http.createServer((req, res) => setTimeout(() => res.end(), req.url === "/slow" ? 120 : 0));
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  try {
    const fast = Array.from({ length: 29 }, (_, i) => ({ url: `/f${i}`, expect: [200] }));
    const r = await runScenario({
      origin: `http://127.0.0.1:${server.address().port}`,
      endpoints: [...fast, { url: "/slow", expect: [200] }],
      concurrency: 1,
      durationMs: 600,
      thresholds: { p95Ms: 80, maxErrorRate: 0.01 },
    });
    assert.equal(r.pass, false);
    assert.match(failuresOf(r), /\/slow p95/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("stress: a limiter that could not be measured is not a pass", async () => {
  const short = await scenario(() => 200, limited(100_000, 0.05));
  assert.equal(short.pass, false);
  assert.match(failuresOf(short), /limiter on \/l was not measured/);
  const unreached = await scenario(() => 200, limited(1_000_000));
  assert.equal(unreached.pass, false);
  assert.match(failuresOf(unreached), /limiter on \/l was never reached/);
});

test("stress: a request that got no answer is not counted as one the limiter let through", async () => {
  let n = 0;
  const server = http.createServer((req, res) => {
    n += 1;
    if (n % 2 === 0) return req.socket.destroy();
    res.statusCode = n <= 3 ? 200 : 429;
    res.end();
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  try {
    const r = await runScenario({ origin: `http://127.0.0.1:${server.address().port}`, endpoints: limited(2), concurrency: 1, durationMs: 150, thresholds });
    assert.equal(r.limiters[0].served, 2, failuresOf(r));
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

// ---- the command line, against a local target that answers ios-shell's expected 307 ---

const CLI = fileURLToPath(new URL("../stress.mjs", import.meta.url));

function cli(origin, ...more) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [CLI, "--base", origin, "--sections", "ios-shell", "--concurrency", "1", "--duration", "0.3", ...more]);
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => done({ code, out }));
  });
}

test("stress command line: a planted fault must be asked for properly and must be hit", async () => {
  const s = await serve(() => 307);
  try {
    const healthy = await cli(s.origin);
    assert.equal(healthy.code, 0, healthy.out);
    const hit = await cli(s.origin, "--plant-status", "500", "--plant-match", ".");
    assert.equal(hit.code, 1, hit.out);
    for (const args of [
      ["--plant-status", "500"],
      ["--plant-delay-ms", "50"],
      ["--plant-match", "."],
    ]) {
      const r = await cli(s.origin, ...args);
      assert.equal(r.code, 2, `${args.join(" ")}: ${r.out}`);
    }
    const missed = await cli(s.origin, "--plant-status", "500", "--plant-match", "^/never-requested");
    assert.equal(missed.code, 2, missed.out);
    assert.match(missed.out, /planted fault was never hit/);
    const everything = await cli(s.origin, "--max-error-rate", "1");
    assert.equal(everything.code, 2, everything.out);
  } finally {
    s.close();
  }
});
