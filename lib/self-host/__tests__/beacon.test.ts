import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { runHealthChecks } = vi.hoisted(() => ({ runHealthChecks: vi.fn() }));
vi.mock("@/lib/ops/health-checks", () => ({ runHealthChecks }));

import { BEACON_EVERY_MS, BEACON_FIRST_MS, sendBeacon, startBeacon } from "../beacon";

let stop: () => void = () => {};
const send = vi.fn();
const sent = () => JSON.parse(send.mock.calls[0][1].body as string);

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "info").mockImplementation(() => {});
  runHealthChecks.mockReset().mockResolvedValue({ ok: true });
  send.mockReset().mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", send);
  vi.stubEnv("SELF_HOSTED", "true");
  vi.stubEnv("RESTOREASSIST_LICENCE", "RA1.payload.signature");
  vi.stubEnv("GIT_SHA", "abc123");
});
afterEach(() => {
  stop();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("sendBeacon", () => {
  it("sends the licence, the version and a yes or no on health, and nothing else", async () => {
    await sendBeacon();
    expect(send).toHaveBeenCalledTimes(1);
    const [url, init] = send.mock.calls[0];
    expect(url).toBe("https://restoreassist.app/api/self-host/beacon");
    expect(init).toMatchObject({
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(sent()).toEqual({
      licence: "RA1.payload.signature",
      version: "abc123",
      healthy: true,
    });
  });

  it("reports unhealthy without saying why", async () => {
    runHealthChecks.mockResolvedValue({
      ok: false,
      env: { status: "error", missing: ["DATABASE_URL"] },
    });
    await sendBeacon();
    expect(sent()).toEqual({
      licence: "RA1.payload.signature",
      version: "abc123",
      healthy: false,
    });
  });

  it("reports unhealthy when the check fails or never answers", async () => {
    runHealthChecks.mockRejectedValue(new Error("client name in an error"));
    await sendBeacon();
    expect(sent().healthy).toBe(false);

    send.mockClear();
    runHealthChecks.mockReturnValue(new Promise(() => {}));
    const pending = sendBeacon();
    await vi.advanceTimersByTimeAsync(10_000);
    await pending;
    expect(sent().healthy).toBe(false);
  });

  it.each([undefined, "", "released for Jane at Example Restoration"])(
    "sends 'unknown' when the version setting is %j",
    async (value) => {
      vi.stubEnv("GIT_SHA", value);
      await sendBeacon();
      expect(sent().version).toBe("unknown");
    },
  );

  it("sends nothing without a licence, as nobody could tell whose copy it is", async () => {
    vi.stubEnv("RESTOREASSIST_LICENCE", " ");
    await sendBeacon();
    expect(send).not.toHaveBeenCalled();
  });

  it("never throws, and never logs the licence or the error, when it cannot be delivered", async () => {
    send.mockRejectedValue(new Error("refused RA1.payload.signature"));
    await expect(sendBeacon()).resolves.toBeUndefined();
    expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toContain("RA1.");
  });
});

describe("startBeacon", () => {
  it("sends once at start-up, then once a day", async () => {
    stop = startBeacon();
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(BEACON_FIRST_MS);
    expect(send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(BEACON_EVERY_MS);
    expect(send).toHaveBeenCalledTimes(2);
    expect(BEACON_EVERY_MS).toBe(24 * 60 * 60 * 1000);
  });

  it("starting twice still sends one report", async () => {
    stop = startBeacon();
    startBeacon();
    await vi.advanceTimersByTimeAsync(BEACON_FIRST_MS);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, "", "false", "TRUE"])(
    "does nothing on the shared deployment (SELF_HOSTED=%j)",
    async (value) => {
      vi.stubEnv("SELF_HOSTED", value);
      stop = startBeacon();
      await vi.advanceTimersByTimeAsync(2 * BEACON_EVERY_MS);
      expect(send).not.toHaveBeenCalled();
      expect(runHealthChecks).not.toHaveBeenCalled();
    },
  );
});
