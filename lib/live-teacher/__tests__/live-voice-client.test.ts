import { describe, expect, it, vi } from "vitest";

import {
  GEMINI_LIVE_BASE,
  MAX_REFRESH_MS,
  MIN_REFRESH_MS,
  RENEWAL_TIMEOUT_MS,
  TOKEN_REFRESH_LEAD_MS,
  handleLiveEvent,
  refreshDelayMs,
  startLiveVoice,
  type LiveVoiceDeps,
} from "../live-voice-client";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status });

function fakeTrack() {
  return { stop: vi.fn(), enabled: true };
}

function fakeDeps(overrides: Partial<LiveVoiceDeps> = {}) {
  const track = fakeTrack();
  const stream = {
    getTracks: () => [track],
    getAudioTracks: () => [track],
  } as unknown as MediaStream;
  const channel = { onmessage: null as null | ((e: MessageEvent) => void), readyState: "open", send: vi.fn() };
  const pc = {
    addTrack: vi.fn(),
    addTransceiver: vi.fn(),
    createDataChannel: vi.fn(() => channel),
    createOffer: vi.fn(async () => ({ type: "offer", sdp: "v=0 offer" })),
    setLocalDescription: vi.fn(async () => undefined),
    setRemoteDescription: vi.fn(async () => undefined),
    close: vi.fn(),
    ontrack: null,
  };
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const fetchMock = vi.fn(async (url: string) => {
    if (url === "/api/live-teacher/live-token") {
      return json(200, {
        data: { interactionId: "int_1", token: "auth_tokens/t1", expiresAt: "2026-12-17T10:30:00Z" },
      });
    }
    if (url.startsWith(GEMINI_LIVE_BASE)) return json(200, { answer_sdp: "v=0 answer" });
    if (url === "/api/live-teacher/live-tool") return json(200, { data: { nextPrompt: "Laundry: I still need a moisture reading." } });
    return json(404, {});
  });
  const deps: LiveVoiceDeps = {
    fetch: fetchMock as unknown as typeof fetch,
    getUserMedia: vi.fn(async () => stream),
    createPeerConnection: () => pc as unknown as RTCPeerConnection,
    setTimeout: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimeout: vi.fn(),
    now: () => Date.parse("2026-12-17T10:00:00Z"),
    ...overrides,
  };
  return { deps, fetchMock, pc, channel, track, timers };
}

const opts = { inspectionId: "insp-1", onRemoteStream: vi.fn() };

describe("Margot live voice — phone side", () => {
  it("connects over WebRTC with the interaction-scoped token only, never a key", async () => {
    const { deps, fetchMock, pc } = fakeDeps();
    const result = await startLiveVoice(opts, deps);
    expect(result.ok).toBe(true);
    const sdpCall = fetchMock.mock.calls.find(([u]) => String(u).startsWith(GEMINI_LIVE_BASE));
    expect(sdpCall?.[0]).toBe(
      `${GEMINI_LIVE_BASE}/interactions/int_1:webrtc?auth_token=auth_tokens%2Ft1`,
    );
    expect(JSON.parse((sdpCall?.[1] as RequestInit).body as string)).toEqual({ offer_sdp: "v=0 offer" });
    expect(pc.createDataChannel).toHaveBeenCalledWith("events");
    expect(pc.setRemoteDescription).toHaveBeenCalledWith({ type: "answer", sdp: "v=0 answer" });
    expect(JSON.stringify(fetchMock.mock.calls)).not.toMatch(/AIza|x-goog-api-key/);
  });

  it("falls back to tap-to-talk when the workspace has no Gemini key, before touching the mic", async () => {
    const getUserMedia = vi.fn();
    const { deps } = fakeDeps({
      getUserMedia,
      fetch: (async () => json(402, { error: { code: "PAYMENT_REQUIRED" } })) as unknown as typeof fetch,
    });
    expect(await startLiveVoice(opts, deps)).toEqual({ ok: false, fallback: "no_gemini_key" });
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("tells an un-entitled workspace apart from a missing key", async () => {
    const { deps } = fakeDeps({
      fetch: (async () => json(402, { code: "ADDON_REQUIRED" })) as unknown as typeof fetch,
    });
    expect(await startLiveVoice(opts, deps)).toEqual({ ok: false, fallback: "not_entitled" });
  });

  it("falls back on an unsupported browser and on a refused microphone", async () => {
    const unsupported = fakeDeps({ createPeerConnection: undefined });
    expect(await startLiveVoice(opts, unsupported.deps)).toEqual({ ok: false, fallback: "unsupported" });
    const denied = fakeDeps({ getUserMedia: vi.fn(async () => { throw new Error("NotAllowedError"); }) });
    expect(await startLiveVoice(opts, denied.deps)).toEqual({ ok: false, fallback: "mic_denied" });
  });

  it("stops the mic and closes the connection when Google refuses the SDP exchange", async () => {
    const base = fakeDeps();
    const fetchMock = vi.fn(async (url: string) =>
      String(url).startsWith(GEMINI_LIVE_BASE) ? json(401, {}) : base.fetchMock(url),
    );
    const { deps } = { deps: { ...base.deps, fetch: fetchMock as unknown as typeof fetch } };
    expect(await startLiveVoice(opts, deps)).toEqual({ ok: false, fallback: "connect_failed" });
    expect(base.track.stop).toHaveBeenCalled();
    expect(base.pc.close).toHaveBeenCalled();
  });

  it.each([
    ["the microphone is being allowed", "mic"],
    ["Google is answering", "sdp"],
    ["the answer is being applied", "answer"],
    ["the call is live", "live"],
  ])("turns the mic off at once when stopped while %s", async (_, when) => {
    const base = fakeDeps();
    const stop = new AbortController();
    const at = (step: string) => { if (step === when) stop.abort(); };
    const deps: LiveVoiceDeps = {
      ...base.deps,
      getUserMedia: async (c) => { at("mic"); return base.deps.getUserMedia!(c); },
      // A request that never answers, as with a stalled network.
      fetch: ((url: string) => {
        if (!url.startsWith(GEMINI_LIVE_BASE)) return base.fetchMock(url);
        if (when !== "sdp") return base.fetchMock(url);
        queueMicrotask(() => at("sdp"));
        return new Promise(() => undefined);
      }) as unknown as typeof fetch,
    };
    base.pc.setRemoteDescription.mockImplementation(async () => { at("answer"); return undefined; });
    const onStatus = vi.fn();
    const started = startLiveVoice({ ...opts, onStatus, signal: stop.signal }, deps);
    if (when === "sdp") await new Promise((r) => setTimeout(r, 0));
    else expect((await started).ok).toBe(when === "live");
    at("live");
    expect(base.track.stop).toHaveBeenCalledTimes(1);
    expect(onStatus).toHaveBeenLastCalledWith("ended");
  });

  it("never asks for the mic when stopped before the pass arrives", async () => {
    const { deps } = fakeDeps();
    const stop = new AbortController();
    stop.abort();
    expect((await startLiveVoice({ ...opts, signal: stop.signal }, deps)).ok).toBe(false);
    expect(deps.fetch).not.toHaveBeenCalled();
    expect(deps.getUserMedia).not.toHaveBeenCalled();
  });

  const tick = () => new Promise((r) => setTimeout(r, 0));
  function held<T>() {
    let release!: (value: T) => void;
    const promise = new Promise<T>((r) => { release = r; });
    return { promise, release };
  }

  it("never asks for the mic when stopped while the pass is on its way", async () => {
    const { deps, fetchMock, pc } = fakeDeps();
    const stop = new AbortController();
    const pass = held<Response>();
    const ask = vi.fn(() => pass.promise);
    const started = startLiveVoice({ ...opts, signal: stop.signal }, { ...deps, fetch: ask as unknown as typeof fetch });
    await tick();
    expect(ask).toHaveBeenCalledWith("/api/live-teacher/live-token", expect.objectContaining({ signal: stop.signal }));
    stop.abort();
    pass.release(await fetchMock("/api/live-teacher/live-token"));
    expect((await started).ok).toBe(false);
    expect(deps.getUserMedia).not.toHaveBeenCalled();
    expect(pc.createOffer).not.toHaveBeenCalled();
  });

  it("turns the mic off before a slow answer is applied, and never goes live after", async () => {
    const { deps, pc, track, timers } = fakeDeps();
    const stop = new AbortController();
    const applied = held<undefined>();
    pc.setRemoteDescription.mockImplementation(() => applied.promise);
    const onStatus = vi.fn();
    const started = startLiveVoice({ ...opts, onStatus, signal: stop.signal }, deps);
    await tick();
    expect(pc.setRemoteDescription).toHaveBeenCalled();
    stop.abort();
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(pc.close).toHaveBeenCalledTimes(1);
    applied.release(undefined);
    expect((await started).ok).toBe(false);
    expect(onStatus.mock.calls.flat()).toEqual(["connecting", "ended"]);
    expect(timers).toHaveLength(0);
  });

  it("opens no connection when stopped by what 'connecting' sets off", async () => {
    const stop = new AbortController();
    const createPeerConnection = vi.fn();
    const { deps, track } = fakeDeps({ createPeerConnection });
    const onStatus = (status: string) => { if (status === "connecting") stop.abort(); };
    expect((await startLiveVoice({ ...opts, onStatus, signal: stop.signal }, deps)).ok).toBe(false);
    expect(createPeerConnection).not.toHaveBeenCalled();
    expect(track.stop).toHaveBeenCalledTimes(1);
  });

  it("plays nothing that arrives after the call has ended", async () => {
    const { deps, pc } = fakeDeps();
    const onRemoteStream = vi.fn();
    const started = await startLiveVoice({ ...opts, onRemoteStream }, deps);
    const ontrack = pc.ontrack as unknown as (e: unknown) => void;
    ontrack({ streams: [{}] });
    expect(onRemoteStream).toHaveBeenCalledTimes(1);
    if (started.ok) started.session.end();
    ontrack({ streams: [{}] });
    expect(onRemoteStream).toHaveBeenCalledTimes(1);
  });

  const renewed = (over: object) =>
    json(200, { data: { interactionId: "int_1", token: "t2", expiresAt: "2026-12-17T11:00:00Z", ...over } });
  it.each([
    ["is refused, without waiting for the reason", () => ({ ok: false, status: 402, json: () => new Promise(() => undefined) })],
    ["has no usable expiry", () => renewed({ expiresAt: "soon" })],
    ["is for another call", () => renewed({ interactionId: "int_2" })],
  ])("turns the mic off when a renewal %s", async (_, answer) => {
    const { deps, timers, track } = fakeDeps();
    await startLiveVoice(opts, deps);
    deps.fetch = (async () => answer()) as unknown as typeof fetch;
    timers[0].fn();
    await tick();
    expect(track.stop).toHaveBeenCalledTimes(1);
  });

  it("turns the mic off when a renewal is never answered, and carries on when it is", async () => {
    const { deps, timers, track } = fakeDeps();
    await startLiveVoice(opts, deps);
    deps.fetch = (async () => renewed({})) as unknown as typeof fetch;
    timers[0].fn();
    await tick();
    expect(deps.clearTimeout).toHaveBeenCalledWith(2);
    expect(timers.map((t) => t.ms)).toEqual([25 * 60_000, RENEWAL_TIMEOUT_MS, MAX_REFRESH_MS]);
    expect(track.stop).not.toHaveBeenCalled();
    deps.fetch = (() => new Promise(() => undefined)) as unknown as typeof fetch;
    timers[2].fn();
    timers[3].fn();
    expect(track.stop).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["ahead", "2027-01-12T12:00:00Z", MIN_REFRESH_MS],
    ["behind", "2026-11-21T12:00:00Z", MAX_REFRESH_MS],
  ])("renews at a sensible pace when the phone's clock is well %s", async (_, clock, ms) => {
    const { deps, timers } = fakeDeps({ now: () => Date.parse(clock) });
    await startLiveVoice(opts, deps);
    expect(timers[0].ms).toBe(ms);
  });

  it("copes with a refusal that says nothing", async () => {
    const { deps } = fakeDeps({ fetch: (async () => json(402, null)) as unknown as typeof fetch });
    expect(await startLiveVoice(opts, deps)).toEqual({ ok: false, fallback: "not_entitled" });
  });

  it("turns the mic off when the connection can't be made, or drops", async () => {
    const broken = fakeDeps({ createPeerConnection: () => { throw new Error("no peer"); } });
    expect(await startLiveVoice(opts, broken.deps)).toEqual({ ok: false, fallback: "connect_failed" });
    expect(broken.track.stop).toHaveBeenCalled();

    const dropped = fakeDeps();
    await startLiveVoice(opts, dropped.deps);
    const pc = dropped.pc as typeof dropped.pc & { connectionState?: string; onconnectionstatechange?: () => void };
    pc.connectionState = "disconnected"; // can come back by itself
    pc.onconnectionstatechange?.();
    expect(dropped.track.stop).not.toHaveBeenCalled();
    pc.connectionState = "failed";
    pc.onconnectionstatechange?.();
    expect(dropped.track.stop).toHaveBeenCalled();
  });

  it.each([
    ["is lost", async () => { throw new TypeError("Failed to fetch"); }],
    ["can't be read", async () => new Response("<html>")],
  ])("turns the mic off when a renewal %s, and fails cleanly when the first one does", async (_, answer) => {
    const { deps, timers, track } = fakeDeps();
    await startLiveVoice(opts, deps);
    deps.fetch = answer as unknown as typeof fetch;
    timers[0].fn();
    await new Promise((r) => setTimeout(r, 0));
    expect(track.stop).toHaveBeenCalled();
    expect(await startLiveVoice(opts, deps)).toEqual({ ok: false, fallback: "connect_failed" });
  });

  it("schedules a token refresh before the 30-minute pass expires", async () => {
    const { deps, timers } = fakeDeps();
    await startLiveVoice(opts, deps);
    expect(timers[0].ms).toBe(30 * 60_000 - TOKEN_REFRESH_LEAD_MS);
    expect(refreshDelayMs("2026-12-17T10:01:00Z", Date.parse("2026-12-17T10:00:00Z"))).toBe(0);
  });

  it("refreshes for the same interaction, not a new one", async () => {
    const { deps, timers, fetchMock } = fakeDeps();
    await startLiveVoice(opts, deps);
    timers[0].fn();
    await new Promise((r) => setTimeout(r, 0));
    const refresh = fetchMock.mock.calls.filter(([u]) => u === "/api/live-teacher/live-token")[1];
    expect(JSON.parse((refresh[1] as RequestInit).body as string)).toEqual({ interactionId: "int_1" });
  });

  it("forwards a function_call to the server with the open job's id, never the model's arguments", async () => {
    const { fetchMock } = fakeDeps();
    const reply = await handleLiveEvent(
      JSON.stringify({
        event_type: "function_call",
        call_id: "c1",
        name: "check_room_gaps",
        arguments: { inspectionId: "someone_elses" },
      }),
      "insp-1",
      { fetch: fetchMock as unknown as typeof fetch },
    );
    const toolCall = fetchMock.mock.calls.find(([u]) => u === "/api/live-teacher/live-tool");
    expect(JSON.parse((toolCall?.[1] as RequestInit).body as string)).toEqual({
      inspectionId: "insp-1",
      name: "check_room_gaps",
    });
    expect(reply).toMatchObject({
      event_type: "function_result",
      call_id: "c1",
      is_error: false,
      result: { nextPrompt: "Laundry: I still need a moisture reading." },
    });
  });

  it("returns an error result when the server refuses the tool", async () => {
    const reply = await handleLiveEvent(
      JSON.stringify({ event_type: "function_call", call_id: "c2", name: "take_reading" }),
      "insp-1",
      { fetch: (async () => json(400, {})) as unknown as typeof fetch },
    );
    expect(reply).toMatchObject({ call_id: "c2", is_error: true });
  });

  it("ignores events it does not handle and bad JSON", async () => {
    const f = vi.fn();
    expect(await handleLiveEvent("not json", "insp-1", { fetch: f as unknown as typeof fetch })).toBeNull();
    expect(await handleLiveEvent(JSON.stringify({ event_type: "output.audio.start" }), "insp-1", { fetch: f as unknown as typeof fetch })).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });
});
