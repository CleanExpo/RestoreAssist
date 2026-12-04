// A tiny HTTP proxy that plants faults in front of a local server, so a test can be watched
// failing against the real app: requests whose path matches `match` are delayed by
// `delayMs` and/or answered with `status` instead of being forwarded. Everything else is
// passed through unchanged. Local targets only.
import http from "node:http";
import { assertLocalTarget } from "./stress.mjs";

/**
 * startFaultProxy({ target, match: RegExp, delayMs?: number, status?: number, port?: number })
 * Resolves to { url, hits(), close() }; hits() counts the requests a fault was planted on.
 */
export function startFaultProxy({ target, match, delayMs = 0, status = 0, port = 0 }) {
  const origin = new URL(assertLocalTarget(target));
  // A planted fault that plants nothing makes a "watch it fail" run pass, so refuse it.
  const bad = [];
  if (!(match instanceof RegExp)) bad.push("match must be a RegExp");
  if (!Number.isInteger(delayMs) || delayMs < 0) bad.push(`delay ${delayMs} ms (a whole number >= 0)`);
  if (!Number.isInteger(status) || (status !== 0 && (status < 100 || status > 599))) bad.push(`status ${status} (0, or 100 to 599)`);
  if (bad.length === 0 && delayMs === 0 && status === 0) bad.push("neither a delay nor a status is planted");
  if (bad.length) return Promise.reject(new Error(`fault proxy: refusing a fault that plants nothing: ${bad.join("; ")}`));
  let hits = 0;
  const server = http.createServer((req, res) => {
    const planted = match.test(req.url || "");
    if (planted) hits += 1;
    const forward = () => {
      if (planted && status) {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "planted fault" }));
        return;
      }
      const upstream = http.request(
        { hostname: origin.hostname, port: origin.port || 80, path: req.url, method: req.method, headers: { ...req.headers, host: origin.host } },
        (up) => {
          res.writeHead(up.statusCode || 502, up.headers);
          up.pipe(res);
        },
      );
      upstream.on("error", () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      req.pipe(upstream);
    };
    if (planted && delayMs) setTimeout(forward, delayMs);
    else forward();
  });
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      const { port: p } = server.address();
      resolve({ url: `http://127.0.0.1:${p}`, hits: () => hits, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}
