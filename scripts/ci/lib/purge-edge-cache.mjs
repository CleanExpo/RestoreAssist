// Clears Cloudflare's copy of restoreassist.app after a production release.
//
// WHY THIS EXISTS
// ---------------
// Next.js marks prerendered pages `Cache-Control: s-maxage=31536000`, and
// Cloudflare honours it. On 03/12/2026 PR #2771 went live at the origin
// (cf-cache-status MISS showed the new text) while every plain URL kept serving
// the old HTML from Cloudflare (HIT, Age about 34,000 s). A release changed
// nothing the public or an AI crawler could see, and nothing reported it.
//
// WHAT IT DOES, IN ORDER
// ----------------------
// 1. Waits until https://restoreassist.app/api/health reports the build's SHA
//    as deploymentSha. Purging before the new build serves would refill the
//    cache with the old pages.
// 2. Asks Cloudflare to purge everything in the zone
//    (POST /zones/{zone}/purge_cache {"purge_everything": true}) and requires
//    an HTTP success AND `success: true` in the reply.
// 3. Reads the homepage once more and requires a cf-cache-status header that is
//    not an old HIT. A 200 from the purge API does not prove eviction (Cloudflare
//    says so in its own docs), so this step is the evidence.
//
// A missing token or zone is NOT PURGED (exit 2), never a quiet pass: the run
// goes red so a release with a stale edge cannot look finished.
//
// The origin is fixed. There is no host argument, so the token can only ever be
// used against the zone it was issued for and checked against this site.

export const PRODUCTION_ORIGIN = "https://restoreassist.app";
export const HEALTH_URL = `${PRODUCTION_ORIGIN}/api/health`;
export const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";
export const FRESH_MAX_AGE_SECONDS = 120;

const SHA_RE = /^[0-9a-f]{40}$/;
const ZONE_RE = /^[0-9a-f]{32}$/;

export class NotPurgedError extends Error {}

export function parseArgs(argv) {
  const out = { sha: "", timeoutSeconds: 1800, intervalSeconds: 15 };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === "--sha" && value !== undefined) {
      out.sha = value;
      i += 1;
    } else if (key === "--timeout-seconds" && value !== undefined) {
      out.timeoutSeconds = Number(value);
      i += 1;
    } else {
      throw new Error(`usage: purge-edge-cache.mjs --sha <40-hex> [--timeout-seconds N]; unexpected ${JSON.stringify(key)}`);
    }
  }
  if (!SHA_RE.test(out.sha)) {
    throw new Error(`usage: purge-edge-cache.mjs --sha <40-hex>; --sha must be a full lowercase commit SHA, got ${JSON.stringify(out.sha)}`);
  }
  if (!Number.isInteger(out.timeoutSeconds) || out.timeoutSeconds < 1 || out.timeoutSeconds > 3600) {
    throw new Error("--timeout-seconds must be a whole number from 1 to 3600");
  }
  return out;
}

export function readCloudflareConfig(env) {
  const token = (env.CLOUDFLARE_API_TOKEN ?? "").trim();
  const zone = (env.CLOUDFLARE_ZONE_ID ?? "").trim();
  const missing = [];
  if (!token) missing.push("CLOUDFLARE_API_TOKEN");
  if (!zone) missing.push("CLOUDFLARE_ZONE_ID");
  if (missing.length) {
    throw new NotPurgedError(
      `${missing.join(" and ")} not set. Cloudflare may keep serving the previous release's pages for up to a year.`,
    );
  }
  if (!ZONE_RE.test(zone)) {
    throw new NotPurgedError("CLOUDFLARE_ZONE_ID is not a 32-character lowercase hex zone id.");
  }
  return { token, zone };
}

export async function waitForDeployedSha({ sha, fetchImpl, sleep, now, timeoutSeconds, intervalSeconds, log }) {
  const deadline = now() + timeoutSeconds * 1000;
  let last = "";
  for (;;) {
    let observed = "unreadable";
    try {
      const res = await fetchImpl(`${HEALTH_URL}?purge-wait=${Date.now()}`, { headers: { accept: "application/json" } });
      if (res.ok) {
        const body = await res.json();
        observed = typeof body?.deploymentSha === "string" && body.deploymentSha ? body.deploymentSha : "absent";
      } else {
        observed = `HTTP ${res.status}`;
      }
    } catch (error) {
      observed = `error ${error instanceof Error ? error.message : String(error)}`;
    }
    if (observed === sha) {
      log(`production is serving ${sha}`);
      return observed;
    }
    if (observed !== last) log(`waiting for ${sha}; /api/health deploymentSha is ${observed}`);
    last = observed;
    if (now() >= deadline) {
      // Runs can finish out of commit order, so this build may have been overtaken by a newer
      // one. When production is up and names another commit, return it: the caller still purges,
      // because a purge only refills the edge from whatever is live, so the live build is never
      // left behind an old cached page. Only an unreadable production purges nothing.
      if (/^[0-9a-f]{40}$/.test(observed)) return observed;
      throw new Error(`production did not report ${sha} within ${timeoutSeconds}s (last: ${observed}); nothing was purged`);
    }
    await sleep(intervalSeconds * 1000);
  }
}

export async function purgeEverything({ token, zone, fetchImpl }) {
  const res = await fetchImpl(`${CLOUDFLARE_API}/zones/${zone}/purge_cache`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ purge_everything: true }),
  });
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok || body?.success !== true) {
    const codes = Array.isArray(body?.errors)
      ? body.errors.map((e) => `${e?.code ?? "?"} ${e?.message ?? ""}`.trim()).join("; ")
      : "no error detail";
    throw new Error(`Cloudflare purge refused: HTTP ${res.status}, success=${body?.success}, ${codes}`);
  }
  return body?.result?.id ?? "";
}

// Allow-list, not deny-list: only these answers prove the edge is not serving the old page.
// STALE and UPDATING mean Cloudflare is still handing out an old copy; anything unknown fails.
const FRESH_CACHE_STATUSES = new Set(["MISS", "EXPIRED", "DYNAMIC", "BYPASS", "REVALIDATED"]);

/** Why this answer does not prove a fresh edge copy, or "" when it does. */
export function staleReason(res) {
  if (!res.ok) return `the homepage answered HTTP ${res.status}, so a fresh copy cannot be confirmed`;
  const status = (res.headers.get("cf-cache-status") ?? "").trim().toUpperCase();
  if (!status) return "no cf-cache-status header, so whether Cloudflare still holds an old copy cannot be told";
  if (FRESH_CACHE_STATUSES.has(status)) return "";
  if (status !== "HIT") return `cf-cache-status ${status} does not prove a fresh copy`;
  const rawAge = (res.headers.get("age") ?? "").trim();
  if (!/^\d+$/.test(rawAge)) return `HIT with an unreadable age header "${rawAge}"`;
  const age = Number(rawAge);
  return age <= FRESH_MAX_AGE_SECONDS ? "" : `Cloudflare still serves a copy ${age}s old (HIT)`;
}

export async function confirmEdgeFresh({ fetchImpl, sleep, attempts = 3, log }) {
  let reason = "";
  for (let i = 1; i <= attempts; i += 1) {
    const res = await fetchImpl(`${PRODUCTION_ORIGIN}/`, { method: "GET" });
    reason = staleReason(res);
    if (!reason) {
      log(`edge copy is fresh: HTTP ${res.status}, cf-cache-status ${res.headers.get("cf-cache-status")}, age ${res.headers.get("age") ?? "none"}`);
      return;
    }
    if (i < attempts) await sleep(5000);
  }
  throw new Error(`purge not confirmed: ${reason}`);
}

export async function main(argv = process.argv.slice(2), env = process.env, deps = {}) {
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? ((line) => console.log(`[purge-edge-cache] ${line}`));
  const error = deps.error ?? ((line) => console.error(`[purge-edge-cache] ${line}`));
  try {
    const args = parseArgs(argv);
    const { token, zone } = readCloudflareConfig(env);
    const served = await waitForDeployedSha({ sha: args.sha, fetchImpl, sleep, now, timeoutSeconds: args.timeoutSeconds, intervalSeconds: args.intervalSeconds, log });
    const id = await purgeEverything({ token, zone, fetchImpl });
    log(`Cloudflare accepted purge_everything${id ? ` (request ${id})` : ""}`);
    await confirmEdgeFresh({ fetchImpl, sleep, log });
    if (served !== args.sha) {
      // Still red: this build never reached production within the wait, and that is worth a look.
      error(
        `FAIL: production did not report ${args.sha} within ${args.timeoutSeconds}s; it serves ${served}, ` +
          `so the edge was purged anyway to match the live build`,
      );
      return 1;
    }
    log(`PURGED: ${PRODUCTION_ORIGIN} serves ${args.sha} through a fresh edge copy`);
    return 0;
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : String(caught);
    if (caught instanceof NotPurgedError) {
      error(`NOT PURGED: ${message}`);
      return 2;
    }
    error(`FAIL: ${message}`);
    return 1;
  }
}
