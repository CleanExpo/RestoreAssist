/**
 * In-memory cap for the public MCP endpoint. No database and no shared store.
 *
 * The key is an address taken from the request, so the table is bounded three
 * ways: a key is cut to MAX_KEY_LENGTH characters, expired keys are swept at
 * most once a second (a sweep on every call is quadratic under a flood of new
 * keys), and once MAX_KEYS addresses are held a new address is refused until
 * old ones expire. Addresses already held keep working.
 */

const WINDOW_MS = 60_000;
const MAX_REQUESTS = 30;
const MAX_KEYS = 10_000;
const MAX_KEY_LENGTH = 64;
const SWEEP_EVERY_MS = 1_000;
const SWEEP_MIN_SIZE = 64;

const hits = new Map<string, number[]>();
let lastSweep = 0;

export function resetPublicMcpRateLimitForTests(): void {
  hits.clear();
  lastSweep = 0;
}

export function publicMcpRateLimitMax(): number {
  return MAX_REQUESTS;
}

export function publicMcpRateLimitKeyLimit(): number {
  return MAX_KEYS;
}

export function publicMcpRateLimitEntriesForTests(): number {
  return hits.size;
}

function sweepExpired(now: number): void {
  if (hits.size < SWEEP_MIN_SIZE) return;
  if (now - lastSweep < SWEEP_EVERY_MS) return;
  lastSweep = now;
  for (const [key, stamps] of hits) {
    const recent = stamps.filter((stamp) => now - stamp < WINDOW_MS);
    if (recent.length === 0) hits.delete(key);
    else if (recent.length !== stamps.length) hits.set(key, recent);
  }
}

export function takePublicMcpRateLimit(
  ip: string,
  now = Date.now(),
): { ok: true; remaining: number } | { ok: false; retryAfterSec: number } {
  const key = ip.slice(0, MAX_KEY_LENGTH);
  sweepExpired(now);
  const held = hits.get(key);
  if (!held && hits.size >= MAX_KEYS) {
    return { ok: false, retryAfterSec: Math.ceil(WINDOW_MS / 1000) };
  }
  const recent = (held ?? []).filter((stamp) => now - stamp < WINDOW_MS);
  if (recent.length >= MAX_REQUESTS) {
    const retryAfterSec = Math.max(1, Math.ceil((WINDOW_MS - (now - recent[0])) / 1000));
    hits.set(key, recent);
    return { ok: false, retryAfterSec };
  }
  recent.push(now);
  hits.set(key, recent);
  return { ok: true, remaining: MAX_REQUESTS - recent.length };
}
