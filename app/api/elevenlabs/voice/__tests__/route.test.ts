/**
 * Owner decision 17/12/2026: text-to-speech runs on the client's OWN
 * ElevenLabs key behind the Voice add-on. It never calls Synthex or any
 * platform key, and fails closed (402) without the add-on or a key.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const m = vi.hoisted(() => ({
  session: vi.fn(),
  rate: vi.fn(),
  sub: vi.fn(),
  addon: vi.fn(),
  resolve: vi.fn(),
  tts: vi.fn(),
  list: vi.fn(),
  synthex: vi.fn(),
}));
const { NoWorkspaceKeyError } = vi.hoisted(() => {
  class NoWorkspaceKeyError extends Error {}
  return { NoWorkspaceKeyError };
});

vi.mock("next-auth", () => ({ getServerSession: m.session }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: m.rate }));
vi.mock("@/lib/billing/subscription-gate", () => ({ requireActiveSubscription: m.sub }));
vi.mock("@/lib/entitlements", () => ({ requireAddon: m.addon }));
vi.mock("@/lib/ai/resolve-workspace-ai-key", () => ({ resolveWorkspaceElevenLabsKey: m.resolve, NoWorkspaceKeyError }));
vi.mock("@/lib/elevenlabs/client", async (orig) => ({
  ...(await orig<typeof import("@/lib/elevenlabs/client")>()),
  textToSpeech: m.tts,
  listVoices: m.list,
}));
vi.mock("@/lib/synthex/client", () => ({ generateVoice: m.synthex, streamVoice: m.synthex, listVoices: m.synthex }));

import { GET, POST } from "../route";

const post = (body: unknown) =>
  POST(new NextRequest("http://localhost/api/elevenlabs/voice", { method: "POST", body: JSON.stringify(body) }));

afterEach(() => vi.unstubAllGlobals());

beforeEach(() => {
  vi.clearAllMocks();
  m.session.mockResolvedValue({ user: { id: "user-1" } });
  m.rate.mockResolvedValue(null);
  m.sub.mockResolvedValue(null);
  m.addon.mockResolvedValue({ allowed: true, sku: "VOICE", workspaceId: "ws-1" });
  m.resolve.mockResolvedValue({ workspaceId: "ws-1", apiKey: "client-key", voiceId: "clientVoice123" });
  m.tts.mockResolvedValue(Buffer.from("mp3"));
});

describe("/api/elevenlabs/voice on the client's own key", () => {
  it.each(["invalid/id", "short", 123])("rejects invalid voice ID %j before synthesis", async (voice_id) => {
    const res = await post({ text: "Hi", voice_id });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "That voice ID isn't valid." });
    expect(m.tts).not.toHaveBeenCalled();
  });

  it("speaks with the add-on workspace's own key and its default voice", async () => {
    const res = await post({ text: "Drying check booked for Tuesday." });
    expect(res.status).toBe(200);
    expect(res.headers.has("X-Streaming")).toBe(false);
    expect(m.resolve).toHaveBeenCalledWith("user-1", "ws-1");
    expect(m.tts).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Drying check booked for Tuesday.", voice_id: "clientVoice123" }),
      { apiKey: "client-key", voiceId: "clientVoice123" },
    );
    expect(m.synthex).not.toHaveBeenCalled();
  });

  it("forwards audio before the stream ends using the workspace key", async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const audio = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        c.enqueue(new TextEncoder().encode("first"));
      },
    });
    const upstream = vi.fn().mockResolvedValue(new Response(audio));
    vi.stubGlobal("fetch", upstream);
    const res = await post({ text: "Hi", stream: true, voice_id: "chosenVoice" });
    expect(upstream).toHaveBeenCalledWith(
      "https://api.elevenlabs.io/v1/text-to-speech/chosenVoice/stream",
      expect.objectContaining({ headers: expect.objectContaining({ "xi-api-key": "client-key" }) }),
    );
    expect(m.tts).not.toHaveBeenCalled();
    expect(m.synthex).not.toHaveBeenCalled();
    expect(res.headers.get("Content-Type")).toBe("audio/mpeg");
    expect(res.headers.get("Transfer-Encoding")).toBe("chunked");
    expect(res.headers.get("X-Voice-Id")).toBe("chosenVoice");
    expect(res.headers.has("X-Streaming")).toBe(false);
    const reader = res.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("first");
    controller.close();
    expect((await reader.read()).done).toBe(true);
  });

  it("refuses without the Voice add-on and spends nothing", async () => {
    m.addon.mockResolvedValue({ allowed: false, response: NextResponse.json({}, { status: 402 }) });
    expect((await post({ text: "hi" })).status).toBe(402);
    expect(m.resolve).not.toHaveBeenCalled();
    expect(m.tts).not.toHaveBeenCalled();
  });

  it("refuses with 402 when the workspace has no ElevenLabs key", async () => {
    m.resolve.mockRejectedValue(new NoWorkspaceKeyError());
    const res = await post({ text: "hi" });
    expect(res.status).toBe(402);
    expect(m.tts).not.toHaveBeenCalled();
    expect(m.synthex).not.toHaveBeenCalled();
  });

  it("lists the workspace's own voices", async () => {
    m.list.mockResolvedValue({ voices: [{ voice_id: "v1", name: "Aussie", category: "cloned" }] });
    const res = await GET(new NextRequest("http://localhost/api/elevenlabs/voice?type=all"));
    expect(res.status).toBe(200);
    expect(m.list).toHaveBeenCalledWith("client-key");
    // The response keeps its earlier shape for existing callers.
    const body = await res.json();
    expect(body.voices).toEqual([{ voiceId: "v1", name: "Aussie", category: "cloned" }]);
    expect(body.defaultVoices).toEqual({});
    expect(Object.keys(body.brandVoice).sort()).toEqual(
      ["modelId", "similarityBoost", "stability", "style", "text", "voiceId"],
    );
  });
});
