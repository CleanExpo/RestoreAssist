/**
 * Cap on public funnel writes (the sign-up page view and the submit beacon).
 * Both are unauthenticated, so every request would otherwise insert a row
 * and take a database connection. Callers still succeed when a write is refused.
 *
 * The address is the last X-Forwarded-For hop, the same rule as
 * lib/rate-limiter.ts. An earlier hop can be forged, so it is not the key.
 */

const WINDOW_MS = 60_000;
const MAX_PER_IP = 10;
const MAX_PER_INSTANCE = 120;
const MAX_KEYS = 2_000;

const byIp = new Map<string, number[]>();
let globalStamps: number[] = [];

export function resetSignupViewLimitForTests(): void {
  byIp.clear();
  globalStamps = [];
}

export function clientIpFromHeaders(headerList: {
  get(name: string): string | null;
}): string {
  const forwarded = headerList.get("x-forwarded-for");
  if (forwarded) {
    const hops = forwarded
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    const last = hops[hops.length - 1];
    if (last) return last;
  }
  return headerList.get("x-real-ip") || "unknown";
}

export function signupViewLimitEntriesForTests(): number {
  return byIp.size;
}

function prune(now: number): void {
  if (byIp.size < 64) return;
  for (const [key, stamps] of byIp) {
    const recent = stamps.filter((stamp) => now - stamp < WINDOW_MS);
    if (recent.length === 0) byIp.delete(key);
    else if (recent.length !== stamps.length) byIp.set(key, recent);
  }
}

/** True when this view may be written. False leaves the page unchanged. */
export function takeSignupViewSlot(ip: string, now = Date.now()): boolean {
  prune(now);
  globalStamps = globalStamps.filter((stamp) => now - stamp < WINDOW_MS);
  if (globalStamps.length >= MAX_PER_INSTANCE) return false;

  const key = ip || "unknown";
  const recent = (byIp.get(key) ?? []).filter((stamp) => now - stamp < WINDOW_MS);
  if (recent.length >= MAX_PER_IP) {
    byIp.set(key, recent);
    return false;
  }
  if (!byIp.has(key) && byIp.size >= MAX_KEYS) return false;

  recent.push(now);
  byIp.set(key, recent);
  globalStamps.push(now);
  return true;
}
