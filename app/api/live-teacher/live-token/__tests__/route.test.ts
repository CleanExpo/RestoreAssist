import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockSession = vi.fn();
vi.mock("next-auth", () => ({ getServerSession: (...a: unknown[]) => mockSession(...a) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: vi.fn(async () => null) }));

const mockHasSub = vi.fn();
vi.mock("@/lib/billing/subscription-gate", () => ({
  hasActiveSubscription: (...a: unknown[]) => mockHasSub(...a),
}));
const mockAddon = vi.fn();
vi.mock("@/lib/entitlements", () => ({ requireAddon: (...a: unknown[]) => mockAddon(...a) }));

const { MockNoKey } = vi.hoisted(() => ({ MockNoKey: class extends Error {} }));
const mockResolve = vi.fn();
vi.mock("@/lib/ai/resolve-workspace-ai-key", () => ({
  resolveWorkspaceAiKey: (...a: unknown[]) => mockResolve(...a),
  NoWorkspaceKeyError: MockNoKey,
}));
const mockCreds = vi.fn();
vi.mock("@/lib/workspace/provider-connections", () => ({
  getProviderCredentials: (...a: unknown[]) => mockCreds(...a),
}));

import { POST, LIVE_VOICE_DEFAULT_MODEL } from "../route";

const req = () =>
  new NextRequest("http://localhost/api/live-teacher/live-token", { method: "POST" });

const fetchMock = vi.fn();

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  mockSession.mockResolvedValue({ user: { id: "user-1" } });
  mockHasSub.mockResolvedValue(true);
  mockAddon.mockResolvedValue({ allowed: true });
  mockResolve.mockResolvedValue({ workspaceId: "ws-1", apiKey: "AIza-client-key" });
  mockCreds.mockResolvedValue({ apiKey: "AIza-client-key" });
});

describe("POST /api/live-teacher/live-token", () => {
  it("mints a single-use, model-locked pass on the client's own Gemini key and never returns the key", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ token: { name: "auth_tokens/abc123" } }), { status: 200 }),
    );

    const res = await POST(req());
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data).toMatchObject({ token: "auth_tokens/abc123", model: LIVE_VOICE_DEFAULT_MODEL });
    expect(JSON.stringify(json)).not.toContain("AIza-client-key");

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/auth_tokens");
    expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe("AIza-client-key");
    const body = JSON.parse(init.body as string);
    expect(body.uses).toBe(1);
    expect(body.liveConnectConstraints.model).toBe(`models/${LIVE_VOICE_DEFAULT_MODEL}`);
    expect(mockResolve).toHaveBeenCalledWith("user-1", "GOOGLE");
  });

  it("uses the workspace's saved live model, but ignores a saved text model", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ token: { name: "t" } }), { status: 200 }),
    );
    mockCreds.mockResolvedValueOnce({ apiKey: "k", model: "gemini-live-duplex-1" });
    const a = await (await POST(req())).json();
    expect(a.data.model).toBe("gemini-live-duplex-1");

    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ token: { name: "t" } }), { status: 200 }),
    );
    mockCreds.mockResolvedValueOnce({ apiKey: "k", model: "gemini-3.8-flash" });
    const b = await (await POST(req())).json();
    expect(b.data.model).toBe(LIVE_VOICE_DEFAULT_MODEL);
  });

  it("returns 402 naming the Gemini key when the workspace has none, without calling Google", async () => {
    mockResolve.mockRejectedValueOnce(new MockNoKey("GOOGLE"));
    const res = await POST(req());
    expect(res.status).toBe(402);
    expect((await res.json()).error.code).toBe("PAYMENT_REQUIRED");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("checks subscription and add-on before touching the key", async () => {
    mockHasSub.mockResolvedValueOnce(false);
    expect((await POST(req())).status).toBe(402);
    expect(mockResolve).not.toHaveBeenCalled();

    mockAddon.mockResolvedValueOnce({
      allowed: false,
      response: new Response(JSON.stringify({ code: "ADDON_REQUIRED" }), { status: 402 }),
    });
    const res = await POST(req());
    expect((await res.json()).code).toBe("ADDON_REQUIRED");
    expect(mockResolve).not.toHaveBeenCalled();
  });

  it("rejects an anonymous caller", async () => {
    mockSession.mockResolvedValueOnce(null);
    expect((await POST(req())).status).toBe(401);
  });

  it("returns 502 and logs only the status when Google refuses", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(new Response("bad key AIza-client-key", { status: 400 }));
    const res = await POST(req());
    expect(res.status).toBe(502);
    expect(JSON.stringify(log.mock.calls)).not.toContain("AIza-client-key");
  });
});
