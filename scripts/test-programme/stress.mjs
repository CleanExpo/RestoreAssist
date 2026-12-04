#!/usr/bin/env node
// CLI entry. It always runs main(): there is deliberately no is-this-the-main-module
// check (RA-7785). The load logic lives in ./lib/stress.mjs; sections in ./sections.mjs.
//
// Section stress test. LOCAL OR STAGING-LIKE LOCAL TARGETS ONLY: the runner refuses
// restoreassist.app and every host other than localhost, 127.0.0.1 and [::1].
//
//   node scripts/test-programme/stress.mjs --base http://127.0.0.1:3100 \
//     [--sections inspections,reports] [--concurrency 10] [--duration 20] \
//     [--p95-ms 1500] [--max-error-rate 0.01] [--out stress.json] \
//     [--plant-delay-ms 2000 --plant-match '^/api/inspections']   # planted fault, see below
//
// Load:      --concurrency virtual users, each sending its next request as soon as the last
//            answer arrives, for --duration seconds per section.
// Pass:      every endpoint of the section, on its own measured answers, gives an expected
//            answer, has p95 latency <= --p95-ms and wrong answers <= --max-error-rate
//            (at most 0.05); every declared limiter is shown to hold. See lib/stress.mjs.
// Personas:  "anon" sends no cookie. "owner" signs in through the test-only route
//            /api/test/sign-in-as as the seeded ADMIN account (E2E_USER_EMAIL, default
//            test@restoreassist.app), so the target must run with ALLOW_TEST_HELPERS=true.
// Planted fault: --plant-delay-ms / --plant-status with --plant-match put a fault proxy
//            (lib/fault-proxy.mjs) in front of the target; the matching section must FAIL.
//            Exit 2 if the fault is asked for without --plant-match, or no request hit it.
import { writeFileSync } from "node:fs";
import { SECTIONS, byPriority } from "./sections.mjs";
import { startFaultProxy } from "./lib/fault-proxy.mjs";
import { assertLocalTarget, fillPath, localFetch, runScenario, validateLoad } from "./lib/stress.mjs";

function parse(argv) {
  const o = { base: "", sections: "", concurrency: 10, duration: 20, p95Ms: 1500, maxErrorRate: 0.01, out: "", plantDelayMs: 0, plantStatus: 0, plantMatch: "" };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = () => argv[++i];
    if (k === "--base") o.base = v();
    else if (k === "--sections") o.sections = v();
    else if (k === "--concurrency") o.concurrency = Number(v());
    else if (k === "--duration") o.duration = Number(v());
    else if (k === "--p95-ms") o.p95Ms = Number(v());
    else if (k === "--max-error-rate") o.maxErrorRate = Number(v());
    else if (k === "--out") o.out = v();
    else if (k === "--plant-delay-ms") o.plantDelayMs = Number(v());
    else if (k === "--plant-status") o.plantStatus = Number(v());
    else if (k === "--plant-match") o.plantMatch = v();
    else throw new Error(`unknown argument ${k}`);
  }
  if (!o.base) throw new Error("--base is required (a local origin such as http://127.0.0.1:3100)");
  if ((o.plantDelayMs !== 0 || o.plantStatus !== 0) && !o.plantMatch) throw new Error("--plant-delay-ms and --plant-status need --plant-match, or nothing is planted");
  return o;
}

async function signInOwner(origin) {
  const email = process.env.E2E_USER_EMAIL || "test@restoreassist.app";
  const res = await localFetch(origin, "/api/test/sign-in-as", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ role: "ADMIN", email }),
  });
  if (res.status !== 200) throw new Error(`owner sign-in through /api/test/sign-in-as answered ${res.status}; start the target with ALLOW_TEST_HELPERS=true`);
  const token = (res.headers.get("set-cookie") || "").match(/next-auth\.session-token=([^;]+)/)?.[1];
  if (!token) throw new Error("owner sign-in returned no session cookie");
  // On plain http the proxy reads the unprefixed name; send both (see e2e/walkthrough/owner.spec.ts).
  return `__Secure-next-auth.session-token=${token}; next-auth.session-token=${token}`;
}

async function seedInspection(origin, cookie) {
  const res = await localFetch(origin, "/api/test/seed-inspection", {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ inspectionId: "stress-inspection" }),
  });
  const body = await res.json().catch(() => ({}));
  if (res.status !== 200 || !body.inspectionId) throw new Error(`seed-inspection answered ${res.status}`);
  return body.inspectionId;
}

async function main(argv) {
  const o = parse(argv);
  const appOrigin = assertLocalTarget(o.base);
  // Refuse bad numbers before the proxy starts, before sign-in, before any request.
  validateLoad({ concurrency: o.concurrency, durationMs: o.duration * 1000, thresholds: { p95Ms: o.p95Ms, maxErrorRate: o.maxErrorRate } });
  const wanted = o.sections ? new Set(o.sections.split(",")) : null;
  const sections = byPriority().filter((s) => !wanted || wanted.has(s.id));
  if (wanted) for (const id of wanted) if (!SECTIONS.some((s) => s.id === id)) throw new Error(`unknown section ${id}`);

  let proxy = null;
  let origin = appOrigin;
  if (o.plantMatch) {
    proxy = await startFaultProxy({ target: appOrigin, match: new RegExp(o.plantMatch), delayMs: o.plantDelayMs, status: o.plantStatus });
    origin = proxy.url;
    console.log(`PLANTED FAULT: ${o.plantDelayMs ? `+${o.plantDelayMs} ms` : ""}${o.plantStatus ? ` status ${o.plantStatus}` : ""} on paths matching ${o.plantMatch}`);
  }
  const needsOwner = sections.some((s) => s.stress.some((e) => e.as === "owner"));
  const cookie = needsOwner ? await signInOwner(appOrigin) : "";
  const vars = sections.some((s) => s.stress.some((e) => e.path.includes("{inspectionId}"))) ? { inspectionId: await seedInspection(appOrigin, cookie) } : {};

  const thresholds = { p95Ms: o.p95Ms, maxErrorRate: o.maxErrorRate };
  const results = [];
  for (const s of sections) {
    // Each section gets its own caller address from the 198.18.0.0/15 benchmark range, so a
    // per-address limiter starts from an empty bucket: the limiter check does not depend on
    // earlier runs or other test traffic. lib/rate-limiter.ts getClientIp takes the LAST
    // x-forwarded-for entry; a local server has nothing to append, while in production the
    // platform appends the real address, so this header isolates local runs only.
    const caller = `198.18.${Math.floor(Math.random() * 256)}.${1 + Math.floor(Math.random() * 254)}`;
    const endpoints = s.stress.map((e) => ({
      url: fillPath(e.path, vars),
      expect: e.expect,
      rateLimit: e.rateLimit,
      headers: { "x-forwarded-for": caller, ...(e.headers ?? {}), ...(e.as === "owner" ? { cookie } : {}) },
    }));
    const r = await runScenario({ origin, endpoints, concurrency: o.concurrency, durationMs: o.duration * 1000, thresholds });
    results.push({ section: s.id, ...r });
    console.log(
      `${r.pass ? "PASS" : "FAIL"} ${s.id.padEnd(15)} ${String(r.requests).padStart(6)} req  ${String(r.rps).padStart(6)} req/s  p50 ${r.p50Ms} ms  p95 ${r.p95Ms} ms  max ${r.maxMs} ms  wrong ${r.wrong}${r.throttled ? `  throttled ${r.throttled}` : ""}${r.failures.length ? `  <- ${r.failures.join("; ")}` : ""}`,
    );
    if (!r.pass) console.log(`     answers: ${JSON.stringify(r.statusCounts)}`);
  }
  if (proxy) {
    await proxy.close();
    if (proxy.hits() === 0) throw new Error(`the planted fault was never hit: no request path matched ${o.plantMatch}`);
  }
  const failed = results.filter((r) => !r.pass).length;
  const summary = { target: appOrigin, plantedFault: o.plantMatch ? { match: o.plantMatch, delayMs: o.plantDelayMs, status: o.plantStatus } : null, load: { concurrency: o.concurrency, durationS: o.duration }, thresholds, sections: results.length, passed: results.length - failed, failed, results };
  if (o.out) writeFileSync(o.out, JSON.stringify(summary, null, 2));
  console.log(`stress: ${results.length} sections, ${results.length - failed} passed, ${failed} failed (load ${o.concurrency} users x ${o.duration} s each; pass = every endpoint answers as expected with p95 <= ${o.p95Ms} ms and wrong answers <= ${o.maxErrorRate * 100}%, and every limiter holds)`);
  return failed ? 1 : 0;
}

let code;
try {
  code = await main(process.argv.slice(2));
} catch (err) {
  console.error(`stress: ${err.message}`);
  code = 2;
}
await new Promise((resolve) => process.stdout.write("", resolve));
await new Promise((resolve) => process.stderr.write("", resolve));
process.exit(code);
