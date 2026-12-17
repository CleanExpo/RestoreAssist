import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const mockSession = vi.fn();
vi.mock("next-auth", () => ({ getServerSession: (...a: unknown[]) => mockSession(...a) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: vi.fn(async () => null) }));

const mockAdmin = vi.fn();
vi.mock("@/lib/admin-auth", () => ({ verifyAdminFromDb: (...a: unknown[]) => mockAdmin(...a) }));
const mockSub = vi.fn();
vi.mock("@/lib/billing/subscription-gate", () => ({
  requireActiveSubscription: (...a: unknown[]) => mockSub(...a),
}));
const mockAddon = vi.fn();
vi.mock("@/lib/entitlements", () => ({ requireAddon: (...a: unknown[]) => mockAddon(...a) }));
vi.mock("@/lib/billing/voice-addon", () => ({ VOICE_SKU: "VOICE" }));
const mockTts = vi.fn();
vi.mock("@/lib/elevenlabs/client", () => ({ textToSpeech: (...a: unknown[]) => mockTts(...a) }));

const { MockNoKey } = vi.hoisted(() => ({ MockNoKey: class extends Error {} }));
const mockVoiceKey = vi.fn();
vi.mock("@/lib/ai/resolve-workspace-ai-key", () => ({
  resolveWorkspaceElevenLabsKey: (...a: unknown[]) => mockVoiceKey(...a),
  NoWorkspaceKeyError: MockNoKey,
}));
const mockLoad = vi.fn();
vi.mock("@/lib/owner-summary/load", () => ({ loadOwnerSummaryJobs: (...a: unknown[]) => mockLoad(...a) }));

import { GET } from "../route";

const req = (q = "") => new NextRequest(`http://localhost/api/owner-summary${q}`);
const jobs = [
  {
    jobNumber: "NIR-1",
    status: "SCOPED",
    updatedAt: new Date(),
    moistureReadingCount: 0,
    photoCount: 1,
    classificationCount: 1,
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  mockAdmin.mockResolvedValue({ user: { id: "owner-1" } });
  mockSub.mockResolvedValue(null);
  mockAddon.mockResolvedValue({ allowed: true });
  mockLoad.mockResolvedValue(jobs);
  mockVoiceKey.mockResolvedValue({ apiKey: "el-client-key", voiceId: "v1" });
  mockTts.mockResolvedValue(Buffer.from("mp3"));
});

describe("GET /api/owner-summary", () => {
  it("refuses anyone who is not the firm owner", async () => {
    mockAdmin.mockResolvedValueOnce({ response: NextResponse.json({}, { status: 403 }) });
    expect((await GET(req())).status).toBe(403);
    expect(mockLoad).not.toHaveBeenCalled();
  });

  it("returns the text summary with no AI or voice call and no paid gates", async () => {
    const res = await GET(req());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.script).toContain("Job NIR-1");
    expect(body.data.script).toContain("Still missing: moisture readings.");
    expect(mockTts).not.toHaveBeenCalled();
    expect(mockSub).not.toHaveBeenCalled();
    expect(mockLoad).toHaveBeenCalledWith({ user: { id: "owner-1", role: "ADMIN" } });
  });

  it("speaks the script on the workspace's own ElevenLabs key", async () => {
    const res = await GET(req("?format=audio"));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("audio/mpeg");
    expect(mockTts.mock.calls[0][1]).toEqual({ apiKey: "el-client-key", voiceId: "v1" });
  });

  it("checks subscription, then the Voice add-on, before resolving any key", async () => {
    mockSub.mockResolvedValueOnce(NextResponse.json({ upgradeRequired: true }, { status: 402 }));
    expect((await GET(req("?format=audio"))).status).toBe(402);
    expect(mockVoiceKey).not.toHaveBeenCalled();

    mockAddon.mockResolvedValueOnce({
      allowed: false,
      response: NextResponse.json({ code: "ADDON_REQUIRED" }, { status: 402 }),
    });
    expect((await (await GET(req("?format=audio"))).json()).code).toBe("ADDON_REQUIRED");
    expect(mockVoiceKey).not.toHaveBeenCalled();
    expect(mockTts).not.toHaveBeenCalled();
  });

  it("stays text-only with no ElevenLabs key, never a platform key", async () => {
    mockVoiceKey.mockRejectedValueOnce(new MockNoKey("ELEVENLABS"));
    const res = await GET(req("?format=audio"));
    expect(res.status).toBe(402);
    expect((await res.json()).voiceUnavailable).toBe(true);
    expect(mockTts).not.toHaveBeenCalled();
  });

  it("does not pick a voice the workspace did not choose", async () => {
    mockVoiceKey.mockResolvedValueOnce({ apiKey: "el-client-key" });
    expect((await GET(req("?format=audio"))).status).toBe(422);
    expect(mockTts).not.toHaveBeenCalled();
  });
});
