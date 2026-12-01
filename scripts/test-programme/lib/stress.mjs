// Load-test logic for the section test programme. The CLI is scripts/test-programme/stress.mjs.
//
// Model: closed loop. `concurrency` virtual users each send one request, wait for the
// answer, and send the next, until `durationMs` has passed. Every answer is timed. An
// answer is "wrong" when the request failed outright or its status is not in the
// endpoint's `expect` list. A scenario passes when EVERY endpoint, on its own measured
// answers, holds all of these (lib/stress-verdict.mjs):
//   - at least one expected answer
//   - p95 latency  <= thresholds.p95Ms
//   - wrong answers / answers <= thresholds.maxErrorRate (at most MAX_ERROR_RATE_CEILING)
// The first answer from each endpoint is a warm-up: it is not measured and proves nothing.
//
// Rate limits: an endpoint guarded by a limiter declares rateLimit: { max, windowS } (the
// same numbers as its applyRateLimit call). Its 429 answers are counted as "throttled",
// neither wrong nor measured, and the limiter itself must be shown to hold: the run is
// shorter than windowS, no more than `max` requests got through (warm-up included; the
// limiters in lib/rate-limiter.ts use a sliding window, so no reset can fall inside the run)
// and at least one was refused. A 429 from an endpoint that declares no limit is a wrong
// answer.
import { judge, percentile } from "./stress-verdict.mjs";

export { percentile };

/** The highest error rate a run may be asked to tolerate. */
export const MAX_ERROR_RATE_CEILING = 0.05;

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
  if (!Number.isFinite(rate) || rate < 0 || rate > MAX_ERROR_RATE_CEILING) bad.push(`max error rate ${rate} (0 to ${MAX_ERROR_RATE_CEILING})`);
  if (bad.length) throw new Error(`stress: refusing an invalid load or threshold: ${bad.join("; ")}`);
}

/**
 * The one owner of the endpoint contract. An entry must match this shape exactly, and anything
 * else is refused before any request, because a field the runner does not understand (a typo,
 * a missing limit) would switch a check off without a word:
 *   url        a string, declared once per scenario (two entries for one URL would share
 *              every answer, so one could pass on the other's answers)
 *   expect     a non-empty list of whole-number statuses, never 429 (a limiter's 429 is
 *              declared through rateLimit, so it is counted against the limit, not as a pass)
 *   rateLimit  undefined, or exactly { max: whole number >= 1, windowS: finite number > 0 }
 *   headers    undefined, or an object of string values
 * Called by runScenario before any request.
 */
const ENDPOINT_KEYS = new Set(["url", "expect", "rateLimit", "headers"]);

export function validateEndpoints(endpoints) {
  if (!Array.isArray(endpoints) || endpoints.length === 0) throw new Error("stress: scenario has no endpoints");
  const seen = new Set();
  for (const e of endpoints) {
    if (typeof e?.url !== "string") throw new Error(`stress: endpoint url ${JSON.stringify(e?.url)} is not a string`);
    const refuse = (why) => {
      throw new Error(`stress: ${e.url} ${why}`);
    };
    const unknown = Object.keys(e).filter((k) => !ENDPOINT_KEYS.has(k));
    if (unknown.length) refuse(`has fields the runner does not read: ${unknown.join(", ")}`);
    if (!Array.isArray(e.expect) || e.expect.length === 0 || !e.expect.every((s) => Number.isInteger(s)))
      refuse(`needs an expect list of whole-number statuses, got ${JSON.stringify(e.expect)}`);
    if (e.expect.includes(429)) refuse("expects 429; declare the limiter with rateLimit instead");
    if (e.rateLimit !== undefined) {
      const r = e.rateLimit;
      const keys = r && typeof r === "object" ? Object.keys(r).sort().join(",") : "";
      if (keys !== "max,windowS" || !Number.isInteger(r.max) || r.max < 1 || !Number.isFinite(r.windowS) || r.windowS <= 0)
        refuse(`rateLimit must be exactly { max: whole number >= 1, windowS: number > 0 }, got ${JSON.stringify(r)}`);
    }
    if (e.headers !== undefined && (typeof e.headers !== "object" || e.headers === null || !Object.values(e.headers).every((v) => typeof v === "string")))
      refuse("headers must be an object of string values");
    if (seen.has(e.url)) refuse("is declared more than once; give each URL one entry");
    seen.add(e.url);
  }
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
  validateEndpoints(endpoints);
  validateLoad({ concurrency, durationMs, thresholds, timeoutMs });
  const startedAt = performance.now();
  const run = await drive({ origin, endpoints, concurrency, durationMs, timeoutMs });
  const spanS = (performance.now() - startedAt) / 1000; // warm-up included: it spends limiter allowance
  const { samples } = run;
  const limiters = endpoints
    .filter((e) => e.rateLimit !== undefined)
    .map((e) => ({ url: e.url, ...e.rateLimit, served: run.served.get(e), throttled: samples.filter((s) => s.endpoint === e && s.throttled).length }));
  const failures = judge({ endpoints, samples, limiters, spanS, thresholds });
  return {
    load: { concurrency, durationS: durationMs / 1000, endpoints: endpoints.map((e) => e.url) },
    thresholds,
    ...summarise(samples, run.measuredS),
    limiters,
    statusCounts: run.statusCounts,
    pass: failures.length === 0,
    failures,
  };
}

/** Sends the warm-up and the measured load. `served` counts HTTP answers other than 429. */
async function drive({ origin, endpoints, concurrency, durationMs, timeoutMs }) {
  // Evidence is filed under the endpoint entry itself, never under a key two entries could share.
  const served = new Map(endpoints.map((e) => [e, 0]));
  const send = async (e) => {
    const r = await timedRequest(origin, e, e.headers ?? {}, timeoutMs);
    if (r.status > 0 && r.status !== 429) served.set(e, served.get(e) + 1);
    return r;
  };
  for (const e of endpoints) await send(e); // warm-up
  const samples = [];
  const statusCounts = {};
  const startedAt = performance.now();
  const deadline = startedAt + durationMs;
  let next = 0;
  async function user() {
    while (performance.now() < deadline) {
      const e = endpoints[next++ % endpoints.length];
      const r = await send(e);
      const throttled = r.status === 429 && e.rateLimit !== undefined;
      const wrong = !throttled && !e.expect.includes(r.status);
      samples.push({ endpoint: e, ms: r.ms, status: r.status, wrong, throttled });
      const key = `${e.url} ${r.status || r.error}`;
      statusCounts[key] = (statusCounts[key] ?? 0) + 1;
    }
  }
  await Promise.all(Array.from({ length: concurrency }, user));
  return { samples, statusCounts, served, measuredS: (performance.now() - startedAt) / 1000 };
}

/** Headline figures. Latency and error rate leave out limiter refusals, which are counted apart. */
function summarise(samples, measuredS) {
  const answers = samples.filter((s) => !s.throttled);
  const sorted = answers.map((s) => s.ms).sort((a, b) => a - b);
  const wrong = answers.filter((s) => s.wrong).length;
  const rounded = (p) => (sorted.length ? Math.round(percentile(sorted, p)) : null);
  return {
    requests: samples.length,
    wrong,
    throttled: samples.length - answers.length,
    errorRate: Number((answers.length ? wrong / answers.length : 1).toFixed(4)),
    rps: Number((samples.length / measuredS).toFixed(1)),
    p50Ms: rounded(50),
    p95Ms: rounded(95),
    maxMs: rounded(100),
  };
}
