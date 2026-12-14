/**
 * Health watch: the live app checks its own public /api/health and emails
 * CRON_ALERT_EMAIL when the check keeps failing.
 *
 * The clock, the probe and the email sender are injected or faked, so the
 * "within a measured time" claim is measured on a simulated clock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ sendEmail: vi.fn() }));
vi.mock("@/lib/email-send", () => ({ sendEmail: mocks.sendEmail }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import {
  HEALTH_ALERT_WITHIN_MS,
  HEALTH_CHECK_EVERY_MS,
  HEALTH_FAILURES_BEFORE_ALERT,
  HEALTH_FIRST_CHECK_MS,
  HEALTH_REMINDER_AFTER_MS,
  createHealthWatcher,
  probeHealth,
  startHealthWatch,
} from "../health-watch";

const T0 = new Date("2026-12-14T00:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);

function watcher(results: Array<{ ok: boolean; detail: string }>) {
  const queue = [...results];
  return createHealthWatcher({
    probe: async () => queue.shift() ?? { ok: true, detail: "HTTP 200" },
    send: mocks.sendEmail,
    recipient: () => "ops@example.com",
  });
}
const down = { ok: false, detail: "HTTP 503" };
const up = { ok: true, detail: "HTTP 200" };

beforeEach(() => {
  mocks.sendEmail.mockReset().mockResolvedValue("msg-1");
  vi.stubEnv("CRON_ALERT_EMAIL", "ops@example.com");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("createHealthWatcher", () => {
  it("does not email on a single failed check", async () => {
    const w = watcher([down, up]);
    expect(await w.check(at(0))).toBe("failing");
    expect(await w.check(at(HEALTH_CHECK_EVERY_MS))).toBe("healthy");
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it("emails the recipient on the second consecutive failure", async () => {
    const w = watcher([down, down]);
    await w.check(at(0));
    const outcome = await w.check(at(HEALTH_CHECK_EVERY_MS));
    expect(HEALTH_FAILURES_BEFORE_ALERT).toBe(2);
    expect(outcome).toBe("alerted");
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
    const mail = mocks.sendEmail.mock.calls[0][0];
    expect(mail.to).toBe("ops@example.com");
    expect(mail.subject).toMatch(/health check is failing/i);
    expect(mail.html).toContain("HTTP 503");
  });

  it("does not repeat the email on every failed check, but reminds after six hours", async () => {
    const w = watcher(Array.from({ length: 200 }, () => down));
    await w.check(at(0));
    await w.check(at(HEALTH_CHECK_EVERY_MS));
    expect(await w.check(at(2 * HEALTH_CHECK_EVERY_MS))).toBe("still-failing");
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
    const later = HEALTH_CHECK_EVERY_MS + HEALTH_REMINDER_AFTER_MS;
    expect(await w.check(at(later))).toBe("reminded");
    expect(mocks.sendEmail).toHaveBeenCalledTimes(2);
  });

  it("sends one recovery email after an alert, none after a blip", async () => {
    const w = watcher([down, down, up, up]);
    await w.check(at(0));
    await w.check(at(HEALTH_CHECK_EVERY_MS));
    expect(await w.check(at(2 * HEALTH_CHECK_EVERY_MS))).toBe("recovered");
    expect(await w.check(at(3 * HEALTH_CHECK_EVERY_MS))).toBe("healthy");
    expect(mocks.sendEmail).toHaveBeenCalledTimes(2);
    expect(mocks.sendEmail.mock.calls[1][0].subject).toMatch(/recovered/i);
  });

  it("retries a recovery email that failed to send", async () => {
    mocks.sendEmail
      .mockResolvedValueOnce("msg-1")
      .mockResolvedValueOnce(null)
      .mockResolvedValue("msg-3");
    const w = watcher([down, down, up, up]);
    await w.check(at(0));
    await w.check(at(HEALTH_CHECK_EVERY_MS));
    expect(await w.check(at(2 * HEALTH_CHECK_EVERY_MS))).toBe("send-failed");
    expect(await w.check(at(3 * HEALTH_CHECK_EVERY_MS))).toBe("recovered");
    expect(mocks.sendEmail).toHaveBeenCalledTimes(3);
  });

  it("retries the alert at the next check when the send fails", async () => {
    mocks.sendEmail.mockResolvedValueOnce(null).mockResolvedValue("msg-2");
    const w = watcher([down, down, down]);
    await w.check(at(0));
    expect(await w.check(at(HEALTH_CHECK_EVERY_MS))).toBe("send-failed");
    expect(await w.check(at(2 * HEALTH_CHECK_EVERY_MS))).toBe("alerted");
    expect(mocks.sendEmail).toHaveBeenCalledTimes(2);
  });

  it("says so, and does not claim an alert, when no recipient is set", async () => {
    const w = createHealthWatcher({
      probe: async () => down,
      send: mocks.sendEmail,
      recipient: () => undefined,
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await w.check(at(0));
    expect(await w.check(at(HEALTH_CHECK_EVERY_MS))).toBe("no-recipient");
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });
});

describe("probeHealth", () => {
  it("passes on 200 (a degraded 200 is not an outage)", async () => {
    const f = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    expect(await probeHealth(f as unknown as typeof fetch)).toMatchObject({
      ok: true,
    });
  });
  it("fails on 503, on a redirect and on a network error", async () => {
    const f503 = vi.fn().mockResolvedValue(new Response("{}", { status: 503 }));
    expect(await probeHealth(f503 as unknown as typeof fetch)).toEqual({
      ok: false,
      detail: "HTTP 503",
    });
    const f302 = vi.fn().mockResolvedValue(new Response(null, { status: 302 }));
    expect((await probeHealth(f302 as unknown as typeof fetch)).ok).toBe(false);
    const fnet = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
    expect(await probeHealth(fnet as unknown as typeof fetch)).toEqual({
      ok: false,
      detail: "TypeError",
    });
  });
});

describe("startHealthWatch (simulated clock)", () => {
  it("emails within the stated time of an outage starting", async () => {
    vi.useFakeTimers({ now: T0 });
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL", "");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://restoreassist.app");
    vi.stubEnv("NEXTAUTH_URL", "https://restoreassist.app");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async () => new Response("{}", { status: 503 })),
    );
    vi.spyOn(console, "log").mockImplementation(() => {});

    const stop = startHealthWatch();
    const outageStartedAt = Date.now();
    let alertedAt: number | null = null;
    for (let step = 0; step < 40 && alertedAt === null; step++) {
      await vi.advanceTimersByTimeAsync(60_000);
      if (mocks.sendEmail.mock.calls.length > 0) alertedAt = Date.now();
    }
    stop();

    expect(alertedAt).not.toBeNull();
    expect(alertedAt! - outageStartedAt).toBeLessThanOrEqual(
      HEALTH_ALERT_WITHIN_MS,
    );
    expect(HEALTH_ALERT_WITHIN_MS).toBeLessThanOrEqual(11 * 60_000);
  });

  it("stays off outside the live host", async () => {
    // Same setup as the live-host test above except NODE_ENV, so the only
    // thing keeping the watch off is the host guard. The clock runs past the
    // first check and two repeats before stopping, so a missing guard shows.
    vi.useFakeTimers({ now: T0 });
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("VERCEL", "");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://restoreassist.app");
    vi.stubEnv("NEXTAUTH_URL", "https://restoreassist.app");
    const fetchSpy = vi
      .fn()
      .mockImplementation(async () => new Response("{}", { status: 503 }));
    vi.stubGlobal("fetch", fetchSpy);
    vi.spyOn(console, "log").mockImplementation(() => {});

    const stop = startHealthWatch();
    await vi.advanceTimersByTimeAsync(
      HEALTH_FIRST_CHECK_MS + 2 * HEALTH_CHECK_EVERY_MS,
    );
    stop();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });
});
