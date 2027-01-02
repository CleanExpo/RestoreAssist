/**
 * Margot live voice, the phone side (founder ruling 17/12/2026).
 *
 * Google's Live Interactions API over WebRTC, the pattern in Google's
 * gemini-live-api-dev skill:
 *   1. Ask our server for a live pass (/api/live-teacher/live-token). The
 *      server creates the interaction on the workspace's own Gemini key and
 *      returns only an interaction-scoped auth token. The key never reaches
 *      the phone.
 *   2. Open a WebRTC peer connection: the microphone goes up as an audio
 *      track, Margot's voice comes back as an audio track, and events travel
 *      on a DataChannel labelled "events".
 *   3. Exchange SDP with Google using the token as `?auth_token=`.
 *   4. On a function_call event, forward it to /api/live-teacher/live-tool,
 *      where the tool runs server-side through dispatchTool (tenancy checked),
 *      and send the function_result back on the DataChannel. The phone never
 *      runs a tool itself.
 *   5. Mint a fresh token for the same interaction before the current one
 *      expires, so a reconnection does not fail.
 *
 * Anything that stops live voice returns a `fallback` reason so the panel
 * keeps tap-to-talk working: no Gemini key, no add-on or subscription, an
 * unsupported browser, or a refused microphone.
 *
 * Browser APIs are injected so the logic is testable without a phone. Real
 * audio quality, echo and earpiece behaviour can only be proven on a device.
 */

export type LiveFallbackReason =
  | "no_gemini_key"
  | "not_entitled"
  | "unsupported"
  | "mic_denied"
  | "connect_failed";

export type LiveVoiceStatus = "connecting" | "live" | "ended";

export interface LiveVoiceDeps {
  fetch: typeof fetch;
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  createPeerConnection?: () => RTCPeerConnection;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  now: () => number;
}

export interface LiveVoiceOptions {
  inspectionId: string;
  /** Receives Margot's voice track; the caller attaches it to an <audio>. */
  onRemoteStream: (stream: MediaStream) => void;
  onStatus?: (status: LiveVoiceStatus) => void;
  onTranscript?: (source: "user" | "model", text: string) => void;
  /** Aborting it stops the microphone and the connection at once, at any point. */
  signal?: AbortSignal;
}

export type LiveVoiceStart =
  | { ok: true; session: LiveVoiceSession }
  | { ok: false; fallback: LiveFallbackReason };

export interface LiveVoiceSession {
  interactionId: string;
  setMuted: (muted: boolean) => void;
  end: () => void;
}

export const GEMINI_LIVE_BASE = "https://generativelanguage.googleapis.com/v1beta";

/** Refresh this long before the token's stated expiry. */
export const TOKEN_REFRESH_LEAD_MS = 5 * 60_000;
/** Never ask again sooner than this, however short a pass is or wrong the phone's clock. */
export const MIN_REFRESH_MS = 30_000;
/** Nor later: a pass lasts half an hour, whatever the phone's clock makes of its expiry. */
export const MAX_REFRESH_MS = 25 * 60_000;
/** How long a renewal may take before the call ends, rather than run on unanswered. */
export const RENEWAL_TIMEOUT_MS = 60_000;

interface LivePass {
  interactionId: string;
  token: string;
  expiresAt: string;
}

async function requestPass(
  deps: LiveVoiceDeps,
  signal?: AbortSignal,
  interactionId?: string,
): Promise<{ ok: true; pass: LivePass } | { ok: false; fallback: LiveFallbackReason }> {
  const res = await deps
    .fetch("/api/live-teacher/live-token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(interactionId ? { interactionId } : {}),
      signal,
    })
    .catch(() => null);
  if (!res) return { ok: false, fallback: "connect_failed" };
  // Only a first refusal is explained. A live call ends on the refusal itself,
  // without waiting for the rest of the answer with the microphone on.
  if (res.status === 402 && !interactionId) {
    const body = (await res.json().catch(() => null)) as {
      error?: { code?: string };
    } | null;
    return {
      ok: false,
      fallback: body?.error?.code === "PAYMENT_REQUIRED" ? "no_gemini_key" : "not_entitled",
    };
  }
  if (!res.ok) return { ok: false, fallback: "connect_failed" };
  const json = (await res.json().catch(() => null)) as { data?: Partial<LivePass> } | null;
  const pass = json?.data;
  if (
    !pass?.interactionId ||
    !pass.token ||
    Number.isNaN(Date.parse(pass.expiresAt ?? "")) ||
    (interactionId && pass.interactionId !== interactionId)
  ) {
    return { ok: false, fallback: "connect_failed" };
  }
  return { ok: true, pass: pass as LivePass };
}

/** Delay until a refresh is due: TOKEN_REFRESH_LEAD_MS before expiry, never negative. */
export function refreshDelayMs(expiresAt: string, now: number): number {
  const expires = Date.parse(expiresAt);
  if (Number.isNaN(expires)) return 0;
  return Math.max(0, expires - now - TOKEN_REFRESH_LEAD_MS);
}

/**
 * Handle one event from the "events" DataChannel. Exported for tests.
 * Returns the function_result to send back, or null when nothing is owed.
 */
export async function handleLiveEvent(
  raw: string,
  inspectionId: string,
  deps: Pick<LiveVoiceDeps, "fetch">,
  onTranscript?: LiveVoiceOptions["onTranscript"],
): Promise<Record<string, unknown> | null> {
  let event: Record<string, unknown>;
  try {
    event = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }

  if (event.event_type === "output.transcript.delta" && onTranscript) {
    const source = event.source === "user" ? "user" : "model";
    if (typeof event.text === "string") onTranscript(source, event.text);
    return null;
  }

  if (event.event_type !== "function_call") return null;
  const callId = typeof event.call_id === "string" ? event.call_id : "";
  const name = typeof event.name === "string" ? event.name : "";

  // Model-supplied arguments are never forwarded: the server takes the
  // inspection from the technician's open job only.
  const res = await deps.fetch("/api/live-teacher/live-tool", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ inspectionId, name }),
  });
  const body = (await res.json().catch(() => ({}))) as { data?: unknown };
  return {
    event_type: "function_result",
    call_id: callId,
    name,
    is_error: !res.ok,
    result: res.ok ? (body.data ?? {}) : { error: "That check could not run." },
  };
}

export async function startLiveVoice(
  options: LiveVoiceOptions,
  deps: LiveVoiceDeps,
): Promise<LiveVoiceStart> {
  if (!deps.getUserMedia || !deps.createPeerConnection) {
    return { ok: false, fallback: "unsupported" };
  }

  const { signal } = options;
  if (signal?.aborted) return { ok: false, fallback: "connect_failed" };
  const first = await requestPass(deps, signal);
  if (!first.ok) return first;
  let pass = first.pass;
  if (signal?.aborted) return { ok: false, fallback: "connect_failed" };

  let mic: MediaStream;
  try {
    mic = await deps.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch {
    return { ok: false, fallback: "mic_denied" };
  }

  let pc: RTCPeerConnection | null = null;
  let ended = false;
  let refreshHandle: unknown = null;

  const end = () => {
    if (ended) return;
    ended = true;
    if (refreshHandle !== null) deps.clearTimeout(refreshHandle);
    signal?.removeEventListener("abort", end);
    for (const track of mic.getTracks()) track.stop();
    pc?.close();
    options.onStatus?.("ended");
  };
  // From here the microphone is on. Nothing below may leave it on: not a step
  // that never answers, a page that is closed, or a connection that drops.
  signal?.addEventListener("abort", end);

  try {
    if (signal?.aborted) throw new Error("stopped while the microphone was being allowed");
    options.onStatus?.("connecting");
    if (ended) throw new Error("stopped as it began connecting");
    pc = deps.createPeerConnection();
    const connection = pc;
    connection.onconnectionstatechange = () => {
      if (["failed", "closed"].includes(connection.connectionState)) end();
    };
    for (const track of mic.getAudioTracks()) pc.addTrack(track, mic);
    pc.addTransceiver?.("audio", { direction: "sendrecv" });
    pc.ontrack = (e: RTCTrackEvent) => {
      if (ended) return;
      const stream = e.streams[0] ?? new MediaStream([e.track]);
      options.onRemoteStream(stream);
    };

    const channel = pc.createDataChannel("events");
    channel.onmessage = (e: MessageEvent) => {
      void handleLiveEvent(String(e.data), options.inspectionId, deps, options.onTranscript).then(
        (reply) => {
          if (reply && !ended && channel.readyState === "open") {
            channel.send(JSON.stringify(reply));
          }
        },
      );
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const sdp = await deps.fetch(
      `${GEMINI_LIVE_BASE}/interactions/${encodeURIComponent(pass.interactionId)}:webrtc?auth_token=${encodeURIComponent(pass.token)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ offer_sdp: offer.sdp }),
        signal,
      },
    );
    if (!sdp.ok) throw new Error(`webrtc exchange ${sdp.status}`);
    const answer = (await sdp.json()) as { answer_sdp?: string };
    if (!answer.answer_sdp) throw new Error("no answer_sdp");
    await pc.setRemoteDescription({ type: "answer", sdp: answer.answer_sdp });
    if (ended) throw new Error("stopped while connecting");
  } catch {
    end();
    return { ok: false, fallback: "connect_failed" };
  }

  // Keep a valid token on hand for reconnection: mint a fresh one for the
  // same interaction before the current one expires.
  const scheduleRefresh = () => {
    refreshHandle = deps.setTimeout(() => {
      refreshHandle = deps.setTimeout(end, RENEWAL_TIMEOUT_MS);
      void requestPass(deps, signal, pass.interactionId).then((next) => {
        if (ended) return;
        deps.clearTimeout(refreshHandle);
        if (next.ok) {
          pass = next.pass;
          scheduleRefresh();
        } else {
          end();
        }
      });
    }, Math.min(MAX_REFRESH_MS, Math.max(MIN_REFRESH_MS, refreshDelayMs(pass.expiresAt, deps.now()))));
  };
  scheduleRefresh();

  options.onStatus?.("live");
  return {
    ok: true,
    session: {
      interactionId: pass.interactionId,
      setMuted: (muted) => {
        for (const track of mic.getAudioTracks()) track.enabled = !muted;
      },
      end,
    },
  };
}

/** Browser defaults; undefined pieces mean "unsupported" and trigger the fallback. */
export function browserLiveVoiceDeps(): LiveVoiceDeps {
  const hasWindow = typeof window !== "undefined";
  return {
    fetch: (...args) => fetch(...args),
    getUserMedia:
      hasWindow && navigator.mediaDevices?.getUserMedia
        ? (c) => navigator.mediaDevices.getUserMedia(c)
        : undefined,
    createPeerConnection:
      hasWindow && typeof window.RTCPeerConnection === "function"
        ? () => new RTCPeerConnection()
        : undefined,
    setTimeout: (fn, ms) => window.setTimeout(fn, ms),
    clearTimeout: (h) => window.clearTimeout(h as number),
    now: () => Date.now(),
  };
}
