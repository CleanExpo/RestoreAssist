// The stress runner's verdict: what a scenario's measured answers prove. A pass needs
// evidence for every endpoint and every declared limiter; "nothing was measured" is a
// failure, never a pass. Warm-up requests are not measurements and are not passed in here.

export function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

const percent = (rate) => `${(rate * 100).toFixed(2)}%`;

/**
 * Judges one endpoint on its own, so a healthy or fast neighbour cannot average it away.
 * `answers` are its measured samples { ms, status, wrong }, without the 429s of its declared
 * limiter: a refusal by the limiter is neither a success nor a latency worth judging.
 */
function endpointFailures(endpoint, answers, thresholds) {
  const { url, expect } = endpoint;
  const failures = [];
  if (!answers.some((a) => expect.includes(a.status))) failures.push(`${url} never gave an expected answer (${expect.join("/")})`);
  if (answers.length === 0) return failures;
  const p95 = percentile(answers.map((a) => a.ms).sort((a, b) => a - b), 95);
  if (p95 > thresholds.p95Ms) failures.push(`${url} p95 ${Math.round(p95)} ms > ${thresholds.p95Ms} ms`);
  const errorRate = answers.filter((a) => a.wrong).length / answers.length;
  if (errorRate > thresholds.maxErrorRate) failures.push(`${url} wrong answers ${percent(errorRate)} > ${percent(thresholds.maxErrorRate)}`);
  return failures;
}

/**
 * A limiter holds only if the run could see it: the whole run is shorter than its window (so
 * no allowance can come back), it let no more than `max` answers through, and it refused at
 * least one request.
 */
function limiterFailure(l, spanS) {
  const limit = `its limit is ${l.max} per ${l.windowS} s`;
  if (spanS >= l.windowS) return `limiter on ${l.url} was not measured: the run took ${spanS.toFixed(2)} s, and ${limit}`;
  if (l.served > l.max) return `limiter on ${l.url} let ${l.served} answers through in ${spanS.toFixed(2)} s; ${limit}`;
  if (l.throttled === 0) return `limiter on ${l.url} was never reached: it refused no request (${l.served} answered); ${limit}`;
  return null;
}

/** samples: [{ endpoint, ms, status, wrong, throttled }]. Returns the list of failures. */
export function judge({ endpoints, samples, limiters, spanS, thresholds }) {
  if (samples.length === 0) return ["no requests completed"];
  return [
    ...endpoints.flatMap((e) => endpointFailures(e, samples.filter((s) => s.endpoint === e && !s.throttled), thresholds)),
    ...limiters.map((l) => limiterFailure(l, spanS)).filter(Boolean),
  ];
}
