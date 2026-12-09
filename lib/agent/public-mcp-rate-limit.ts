/** In-memory cap for the public MCP endpoint. No database and no shared store. */

const WINDOW_MS = 60_000;
const MAX_REQUESTS = 30;

const hits = new Map<string, number[]>();

export function resetPublicMcpRateLimitForTests(): void {
  hits.clear();
}

export function publicMcpRateLimitMax(): number {
  return MAX_REQUESTS;
}

export function publicMcpRateLimitEntriesForTests(): number {
  return hits.size;
}

function pruneExpired(now: number): void {
  if (hits.size < 64) return;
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
  pruneExpired(now);
  const recent = (hits.get(ip) ?? []).filter((stamp) => now - stamp < WINDOW_MS);
  if (recent.length >= MAX_REQUESTS) {
    const retryAfterSec = Math.max(1, Math.ceil((WINDOW_MS - (now - recent[0])) / 1000));
    hits.set(ip, recent);
    return { ok: false, retryAfterSec };
  }
  recent.push(now);
  hits.set(ip, recent);
  return { ok: true, remaining: MAX_REQUESTS - recent.length };
}
