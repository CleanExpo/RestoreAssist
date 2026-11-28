// Load-test logic for the section test programme. The CLI is scripts/test-programme/stress.mjs.
//
// Model: closed loop. `concurrency` virtual users each send one request, wait for the
// answer, and send the next, until `durationMs` has passed. Every answer is timed. An
// answer is "wrong" when the request failed outright or its status is not in the
// endpoint's `expect` list. A scenario passes when BOTH hold:
//   - p95 latency  <= thresholds.p95Ms
//   - wrong answers / all answers <= thresholds.maxErrorRate
// The first answer from each endpoint is a warm-up and is not counted.
//
// Rate limits: an endpoint guarded by a limiter declares rateLimit: { max, windowS } (the
// same numbers as its applyRateLimit call). Its 429 answers are counted as "throttled",
// not wrong, and the limiter itself is checked: when the run is no longer than windowS it
// must not let more than `max` answers through (the limiters in lib/rate-limiter.ts use a
// sliding window, so no reset can fall inside the run). A 429 from an endpoint that
// declares no limit is a wrong answer.

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** Throws unless `base` is a plain local origin. Production and every other host are refused. */
export function assertLocalTarget(base) {
  let url;
  try {
    url = new URL(base);
  } catch {
    throw new Error(`stress: target "${base}" is not a URL`);
  }
  if (!/^https?:$/.test(url.protocol)) throw new Error(`stress: target protocol ${url.protocol} refused`);
  if (/restoreassist\.app$/i.test(url.hostname)) throw new Error(`stress: refusing production host ${url.hostname}; use a local target`);
  if (!LOCAL_HOSTS.has(url.hostname)) throw new Error(`stress: refusing non-local host ${url.hostname}; only localhost, 127.0.0.1 and [::1] are allowed`);
  return url.origin;
}

/**
 * The one way the stress runner sends a request: setup calls and timed calls alike. It checks
 * the FINAL URL, not its parts: the path must start with a single "/", and the URL actually
 * handed to fetch must have the checked local origin (so "@evil.example/x" or "//evil.example"
 * cannot change the host). It never follows a redirect, so a local server cannot bounce a
 * request on to another host; a redirect comes back as its own 3xx answer.
 */
export function localFetch(origin, path, init = {}) {
  const local = assertLocalTarget(origin);
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")) {
    throw new Error(`stress: request path ${JSON.stringify(path)} must start with a single "/"`);
  }
  const url = new URL(local + path);
  if (url.origin !== local) throw new Error(`stress: request ${url.href} would leave ${local}; refused`);
  return fetch(url, { ...init, redirect: "manual" });
}

/**
 * Refuses a load or threshold that cannot judge anything: NaN, infinite, negative or out of
 * range. A comparison with NaN is always false, so an unchecked NaN threshold passes every run.
 */
export function validateLoad({ concurrency, durationMs, thresholds, timeoutMs = 15_000 }) {
  const bad = [];
  if (!Number.isInteger(concurrency) || concurrency < 1) bad.push(`concurrency ${concurrency} (a whole number >= 1)`);
  if (!Number.isFinite(durationMs) || durationMs <= 0) bad.push(`duration ${durationMs} ms (> 0)`);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) bad.push(`timeout ${timeoutMs} ms (> 0)`);
  if (!Number.isFinite(thresholds?.p95Ms) || thresholds.p95Ms <= 0) bad.push(`p95 threshold ${thresholds?.p95Ms} ms (> 0)`);
  const rate = thresholds?.maxErrorRate;
  if (!Number.isFinite(rate) || rate < 0 || rate > 1) bad.push(`max error rate ${rate} (0 to 1)`);
  if (bad.length) throw new Error(`stress: refusing an invalid load or threshold: ${bad.join("; ")}`);
}

export function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

/** Fills {name} placeholders in an endpoint path from `vars`; throws on a missing one. */
export function fillPath(p, vars = {}) {
  return p.replace(/\{([a-zA-Z]+)\}/g, (_, k) => {
    if (vars[k] === undefined) throw new Error(`stress: path ${p} needs {${k}} and setup did not provide it`);
    return encodeURIComponent(vars[k]);
  });
}

async function timedRequest(origin, endpoint, headers, timeoutMs) {
  const started = performance.now();
  try {
    const res = await localFetch(origin, endpoint.url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    await res.arrayBuffer();
    return { ms: performance.now() - started, status: res.status };
  } catch (err) {
    return { ms: performance.now() - started, status: 0, error: String(err?.name || err) };
  }
}

/**
 * Runs one scenario. endpoints: [{ url, expect: number[], headers?: object, rateLimit?: { max: number, windowS: number } }].
 * Returns the measured summary; never throws for a bad answer (that is data).
 */
export async function runScenario({ origin, endpoints, concurrency, durationMs, thresholds, timeoutMs = 15_000 }) {
  if (!endpoints.length) throw new Error("stress: scenario has no endpoints");
  validateLoad({ concurrency, durationMs, thresholds, timeoutMs });
  const served = new Map(endpoints.map((e) => [e.url, 0])); // non-429 answers, warm-up included
  const expected = new Map(endpoints.map((e) => [e.url, 0])); // answers in the endpoint's expect list
  const count = (e, status) => {
    if (status !== 429) served.set(e.url, served.get(e.url) + 1);
    if (e.expect.includes(status)) expected.set(e.url, expected.get(e.url) + 1);
  };
  for (const e of endpoints) count(e, (await timedRequest(origin, e, e.headers ?? {}, timeoutMs)).status); // warm-up, not timed
  const samples = [];
  let throttled = 0;
  const statusCounts = {};
  const deadline = performance.now() + durationMs;
  let next = 0;
  const startedAt = performance.now();
  async function user() {
    while (performance.now() < deadline) {
      const e = endpoints[next++ % endpoints.length];
      const r = await timedRequest(origin, e, e.headers ?? {}, timeoutMs);
      count(e, r.status);
      const isThrottle = r.status === 429 && e.rateLimit !== undefined;
      if (isThrottle) throttled++;
      const wrong = r.status === 0 || (!isThrottle && !e.expect.includes(r.status));
      samples.push({ ms: r.ms, wrong, url: e.url });
      const key = `${e.url} ${r.status || r.error}`;
      statusCounts[key] = (statusCounts[key] ?? 0) + 1;
    }
  }
  await Promise.all(Array.from({ length: concurrency }, user));
  const elapsedS = (performance.now() - startedAt) / 1000;
  const sorted = samples.map((s) => s.ms).sort((a, b) => a - b);
  const wrong = samples.filter((s) => s.wrong).length;
  const errorRate = samples.length ? wrong / samples.length : 1;
  const p95 = percentile(sorted, 95);
  const failures = [];
  if (samples.length === 0) failures.push("no requests completed");
  // A pass needs evidence: every endpoint must give at least one answer it is expected to give.
  // Without this, an endpoint that answers only 429 (declared limiter) scores 0 wrong and passes.
  for (const e of endpoints)
    if (expected.get(e.url) === 0) failures.push(`${e.url} never gave an expected answer (${e.expect.join("/")})`);
  if (p95 !== null && p95 > thresholds.p95Ms) failures.push(`p95 ${Math.round(p95)} ms > ${thresholds.p95Ms} ms`);
  const limiters = endpoints
    .filter((e) => e.rateLimit !== undefined)
    .map((e) => ({ url: e.url, ...e.rateLimit, served: served.get(e.url) }));
  for (const l of limiters)
    if (durationMs <= l.windowS * 1000 && l.served > l.max)
      failures.push(`limiter on ${l.url} let ${l.served} answers through in ${durationMs / 1000} s; its limit is ${l.max} per ${l.windowS} s`);
  if (errorRate > thresholds.maxErrorRate) failures.push(`wrong answers ${(errorRate * 100).toFixed(2)}% > ${(thresholds.maxErrorRate * 100).toFixed(2)}%`);
  return {
    load: { concurrency, durationS: durationMs / 1000, endpoints: endpoints.map((e) => e.url) },
    thresholds,
    requests: samples.length,
    wrong,
    throttled,
    limiters,
    errorRate: Number(errorRate.toFixed(4)),
    rps: Number((samples.length / elapsedS).toFixed(1)),
    p50Ms: sorted.length ? Math.round(percentile(sorted, 50)) : null,
    p95Ms: p95 === null ? null : Math.round(p95),
    maxMs: sorted.length ? Math.round(sorted[sorted.length - 1]) : null,
    statusCounts,
    pass: failures.length === 0,
    failures,
  };
}
