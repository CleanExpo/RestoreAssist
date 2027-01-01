/**
 * RA-1132h: Unit tests for Live Teacher API routes.
 * Mocks getServerSession, applyRateLimit, and @/lib/prisma.
 * Does not require a DB connection or API keys.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// Mock next-auth
// ---------------------------------------------------------------------------
vi.mock("next-auth", () => ({
  getServerSession: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  authOptions: {},
}));

// ---------------------------------------------------------------------------
// Mock rate limiter — returns null (not rate-limited) by default
// ---------------------------------------------------------------------------
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: vi.fn().mockResolvedValue(null),
}));

// ---------------------------------------------------------------------------
// Mock admin-auth
// ---------------------------------------------------------------------------
vi.mock("@/lib/admin-auth", () => ({
  verifyAdminFromDb: vi.fn().mockResolvedValue({
    user: { id: "admin-1", role: "ADMIN", organizationId: null },
  }),
}));

// ---------------------------------------------------------------------------
// Mock Prisma
// ---------------------------------------------------------------------------
const mockSessionCreate = vi.fn();
const mockSessionFindFirst = vi.fn();
const mockSessionFindMany = vi.fn();
const mockSessionFindUnique = vi.fn();
const mockUtteranceCreate = vi.fn();
const mockUtteranceCount = vi.fn();
const mockUtteranceAggregate = vi.fn();
const mockUtteranceFindMany = vi.fn();
const mockToolCallFindMany = vi.fn();
const mockToolCallCreate = vi.fn();
const mockInspectionFindFirst = vi.fn();
// buildTeacherContext (RA-6731 follow-up) reads inspection.findUnique; default
// to null → safe-default context so existing turn tests are unaffected.
const mockInspectionFindUnique = vi.fn().mockResolvedValue(null);
// buildTeacherContext also counts baseline (dry-standard) moisture readings.
const mockMoistureReadingCount = vi.fn().mockResolvedValue(0);
const mockUserFindUnique = vi.fn().mockResolvedValue({
  subscriptionStatus: "ACTIVE",
  lifetimeAccess: false,
});

// ---------------------------------------------------------------------------
// Mock the Live Teacher cloud client (RA-6731) — keeps tests offline/key-free
// ---------------------------------------------------------------------------
const mockInvokeClaudeCloud = vi.fn();
vi.mock("@/lib/live-teacher/claude-cloud", () => ({
  invokeClaudeCloud: (...args: unknown[]) => mockInvokeClaudeCloud(...args),
}));

// Founder ruling 17/12/2026 — OpenRouter-only workspaces run Live Teacher on
// their own OpenRouter key and chosen model.
const mockInvokeOpenRouterCloud = vi.fn();
const mockInvokeGeminiCloud = vi.fn();
vi.mock("@/lib/live-teacher/openrouter-cloud", () => ({
  invokeOpenRouterCloud: (...args: unknown[]) =>
    mockInvokeOpenRouterCloud(...args),
  invokeGeminiCloud: (...args: unknown[]) => mockInvokeGeminiCloud(...args),
}));
const mockGetProviderCredentials = vi.fn();
vi.mock("@/lib/workspace/provider-connections", () => ({
  getProviderCredentials: (...args: unknown[]) =>
    mockGetProviderCredentials(...args),
}));

// RA-6963 (BYOK) — the turn route resolves the workspace key after the
// subscription gate. Default to a resolved key (survives vi.clearAllMocks, like
// mockUserFindUnique) so streaming tests stay offline/key-free.
const mockResolveWorkspaceAiKey = vi.fn().mockResolvedValue({
  workspaceId: "ws-1",
  apiKey: "sk-ant-test",
});
class MockNoWorkspaceKeyError extends Error {}
vi.mock("@/lib/ai/resolve-workspace-ai-key", () => ({
  resolveWorkspaceAiKey: (...args: unknown[]) =>
    mockResolveWorkspaceAiKey(...args),
  NoWorkspaceKeyError: MockNoWorkspaceKeyError,
}));

// The AI_COPILOT add-on gate sits between the subscription check and the key
// resolution. Default to ENTITLED (and, like the two mocks above, defined so it
// survives vi.clearAllMocks) so every pre-existing turn test is unaffected by
// the gate's arrival; the gate's own tests below override it per-case.
const mockRequireAddon = vi.fn().mockResolvedValue({
  allowed: true,
  sku: "AI_COPILOT",
  workspaceId: "ws-1",
});
vi.mock("@/lib/entitlements", () => ({
  requireAddon: (...args: unknown[]) => mockRequireAddon(...args),
}));

// ---------------------------------------------------------------------------
// RA-7052 — mock the evidence completeness gate for the "before" snapshot.
// normalizeClaimType runs for real (pure); validateSubmission is mocked.
// ---------------------------------------------------------------------------
const mockValidateSubmission = vi.fn();
vi.mock("@/lib/evidence/submission-gate", () => ({
  validateSubmission: (...args: unknown[]) => mockValidateSubmission(...args),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: (...args: unknown[]) => mockUserFindUnique(...args),
    },
    inspection: {
      findFirst: (...args: unknown[]) => mockInspectionFindFirst(...args),
      findUnique: (...args: unknown[]) => mockInspectionFindUnique(...args),
    },
    liveTeacherSession: {
      create: (...args: unknown[]) => mockSessionCreate(...args),
      findFirst: (...args: unknown[]) => mockSessionFindFirst(...args),
      findMany: (...args: unknown[]) => mockSessionFindMany(...args),
      findUnique: (...args: unknown[]) => mockSessionFindUnique(...args),
    },
    teacherUtterance: {
      create: (...args: unknown[]) => mockUtteranceCreate(...args),
      count: (...args: unknown[]) => mockUtteranceCount(...args),
      aggregate: (...args: unknown[]) => mockUtteranceAggregate(...args),
      findMany: (...args: unknown[]) => mockUtteranceFindMany(...args),
    },
    teacherToolCall: {
      findMany: (...args: unknown[]) => mockToolCallFindMany(...args),
      create: (...args: unknown[]) => mockToolCallCreate(...args),
    },
    moistureReading: {
      count: (...args: unknown[]) => mockMoistureReadingCount(...args),
    },
  },
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
import { getServerSession } from "next-auth";

const mockGetServerSession = vi.mocked(getServerSession);

function makeRequest(
  method: string,
  url: string,
  body?: Record<string, unknown>,
): NextRequest {
  const init: RequestInit = { method };
  if (body) {
    init.body = JSON.stringify(body);
    init.headers = { "Content-Type": "application/json" };
  }
  return new NextRequest(url, init);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("POST /api/live-teacher/session", () => {
  beforeEach(() => vi.clearAllMocks());

  it("1. returns 401 when no session", async () => {
    mockGetServerSession.mockResolvedValue(null);

    const { POST } = await import("../session/route");
    const req = makeRequest(
      "POST",
      "http://localhost/api/live-teacher/session",
      {
        inspectionId: "insp-1",
        jurisdiction: "AU",
        deviceOs: "web",
      },
    );

    const res = await POST(req);
    expect(res.status).toBe(401);
    const json = await res.json();
    expect(json.error.message).toBe("Unauthorized");
  });

  it("2. creates session row and returns sessionId on success", async () => {
    mockGetServerSession.mockResolvedValue({
      user: { id: "user-1", email: "test@example.com" },
    } as any);
    mockInspectionFindFirst.mockResolvedValue({ id: "insp-1" });
    mockSessionCreate.mockResolvedValue({ id: "sess-abc-123" });

    const { POST } = await import("../session/route");
    const req = makeRequest(
      "POST",
      "http://localhost/api/live-teacher/session",
      {
        inspectionId: "insp-1",
        jurisdiction: "AU",
        deviceOs: "web",
      },
    );

    const res = await POST(req);
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.data.sessionId).toBe("sess-abc-123");
    expect(mockSessionCreate).toHaveBeenCalledOnce();
  });

  it("3. stores startCompletionPct from the before-snapshot when claimType resolves (RA-7052)", async () => {
    mockGetServerSession.mockResolvedValue({
      user: { id: "user-1", email: "test@example.com" },
    } as any);
    // "WATER" normalises to the WATER_DAMAGE workflow.
    mockInspectionFindFirst.mockResolvedValue({ id: "insp-1", claimType: "WATER" });
    mockValidateSubmission.mockResolvedValue({ completionPercentage: 40 });
    mockSessionCreate.mockResolvedValue({ id: "sess-with-snapshot" });

    const { POST } = await import("../session/route");
    const req = makeRequest(
      "POST",
      "http://localhost/api/live-teacher/session",
      { inspectionId: "insp-1", jurisdiction: "AU", deviceOs: "web" },
    );

    const res = await POST(req);
    expect(res.status).toBe(201);
    expect(mockValidateSubmission).toHaveBeenCalledWith("insp-1", "WATER_DAMAGE");
    const createData = mockSessionCreate.mock.calls[0][0].data;
    expect(createData.startCompletionPct).toBe(40);
  });

  it("4. omits startCompletionPct when claimType does not resolve, still 201 (RA-7052)", async () => {
    mockGetServerSession.mockResolvedValue({
      user: { id: "user-1", email: "test@example.com" },
    } as any);
    // CONTENTS has no unambiguous JobType mapping → normalizeClaimType → null.
    mockInspectionFindFirst.mockResolvedValue({ id: "insp-1", claimType: "CONTENTS" });
    mockSessionCreate.mockResolvedValue({ id: "sess-no-snapshot" });

    const { POST } = await import("../session/route");
    const req = makeRequest(
      "POST",
      "http://localhost/api/live-teacher/session",
      { inspectionId: "insp-1", jurisdiction: "AU", deviceOs: "web" },
    );

    const res = await POST(req);
    expect(res.status).toBe(201);
    expect(mockValidateSubmission).not.toHaveBeenCalled();
    const createData = mockSessionCreate.mock.calls[0][0].data;
    expect(createData.startCompletionPct).toBeUndefined();
  });
});

describe("POST /api/live-teacher/turn", () => {
  beforeEach(() => vi.clearAllMocks());

  it("3. returns 401 when no session", async () => {
    mockGetServerSession.mockResolvedValue(null);

    const { POST } = await import("../turn/route");
    const req = makeRequest("POST", "http://localhost/api/live-teacher/turn", {
      sessionId: "sess-1",
      utterance: "What is the drying category?",
    });

    const res = await POST(req);
    expect(res.status).toBe(401);
    const json = await res.json();
    expect(json.error.message).toBe("Unauthorized");
  });

  it("returns 402 with the NoWorkspaceKeyError shape when the workspace has no key", async () => {
    mockGetServerSession.mockResolvedValue({
      user: { id: "user-1", email: "test@example.com" },
    } as any);
    // No Anthropic, Gemini or OpenRouter key.
    mockResolveWorkspaceAiKey
      .mockRejectedValueOnce(new MockNoWorkspaceKeyError("ANTHROPIC"))
      .mockRejectedValueOnce(new MockNoWorkspaceKeyError("GOOGLE"))
      .mockRejectedValueOnce(new MockNoWorkspaceKeyError("OPENROUTER"));

    const { POST } = await import("../turn/route");
    const req = makeRequest("POST", "http://localhost/api/live-teacher/turn", {
      sessionId: "sess-1",
      utterance: "What is the drying category?",
    });

    const res = await POST(req);
    expect(res.status).toBe(402);
    const json = await res.json();
    expect(json.error.code).toBe("PAYMENT_REQUIRED");
    // The customer workload must never reach the cloud client on no key.
    expect(mockInvokeClaudeCloud).not.toHaveBeenCalled();
  });

  it("returns 402 ADDON_REQUIRED when the workspace lacks the AI_COPILOT add-on", async () => {
    mockGetServerSession.mockResolvedValue({
      user: { id: "user-1", email: "test@example.com" },
    } as any);
    mockRequireAddon.mockResolvedValueOnce({
      allowed: false,
      reason: "NOT_ENTITLED",
      sku: "AI_COPILOT",
      response: new Response(
        JSON.stringify({ code: "ADDON_REQUIRED", sku: "AI_COPILOT" }),
        { status: 402, headers: { "Content-Type": "application/json" } },
      ),
    });

    const { POST } = await import("../turn/route");
    const req = makeRequest("POST", "http://localhost/api/live-teacher/turn", {
      sessionId: "sess-1",
      utterance: "How many air movers for this room?",
    });

    const res = await POST(req);
    expect(res.status).toBe(402);
    const json = await res.json();
    // The client discriminates on this code to show "Enable Margot" rather than
    // the BYOK "add an API key" CTA.
    expect(json.code).toBe("ADDON_REQUIRED");
    expect(mockRequireAddon).toHaveBeenCalledWith("user-1", "AI_COPILOT", { access: "new_work" });
    expect(mockInvokeClaudeCloud).not.toHaveBeenCalled();
  });

  // ORDERING, LOCKED. The add-on gate must run BEFORE resolveWorkspaceAiKey, so
  // a workspace missing both is told to enable the add-on rather than sent off
  // to provision an Anthropic key that would change nothing. Nothing about the
  // 402 status alone would catch a reordering — only this does.
  it("denies the add-on before ever resolving a workspace key", async () => {
    mockGetServerSession.mockResolvedValue({
      user: { id: "user-1", email: "test@example.com" },
    } as any);
    mockRequireAddon.mockResolvedValueOnce({
      allowed: false,
      reason: "NOT_ENTITLED",
      sku: "AI_COPILOT",
      response: new Response(JSON.stringify({ code: "ADDON_REQUIRED" }), {
        status: 402,
        headers: { "Content-Type": "application/json" },
      }),
    });

    const { POST } = await import("../turn/route");
    const req = makeRequest("POST", "http://localhost/api/live-teacher/turn", {
      sessionId: "sess-1",
      utterance: "What class is this loss?",
    });

    await POST(req);
    expect(mockResolveWorkspaceAiKey).not.toHaveBeenCalled();
  });

  it("4. persists user + assistant utterance and streams SSE", async () => {
    mockGetServerSession.mockResolvedValue({
      user: { id: "user-1", email: "test@example.com" },
    } as any);
    mockSessionFindFirst.mockResolvedValue({
      id: "sess-1",
      userId: "user-1",
      inspectionId: "insp-1",
      jurisdiction: "AU",
    });
    mockUtteranceCount.mockResolvedValue(0);
    mockUtteranceFindMany.mockResolvedValue([]);
    mockUtteranceCreate
      .mockResolvedValueOnce({ id: "utt-user-1" }) // user turn
      .mockResolvedValueOnce({ id: "utt-asst-1" }); // assistant turn
    mockInvokeClaudeCloud.mockResolvedValue({
      content: "Category 2 water. [S500:2021 §10.4.1]",
      clauseRefs: ["[S500:2021 §10.4.1]"],
      confidence: 86,
      toolCalls: [],
      inputTokens: 10,
      outputTokens: 8,
      costAudCents: 1,
    });

    const { POST } = await import("../turn/route");
    const req = makeRequest("POST", "http://localhost/api/live-teacher/turn", {
      sessionId: "sess-1",
      utterance: "What is the drying category?",
    });

    const res = await POST(req);
    expect(res.headers.get("Content-Type")).toContain("text/event-stream");
    expect(res.status).toBe(200);

    // Consume stream and verify both utterances were persisted
    const text = await res.text();
    expect(text).toContain('"type":"token"');
    expect(text).toContain('"type":"done"');
    expect(text).toContain("utt-asst-1");
    // Verify create was called twice: once for user, once for assistant
    expect(mockUtteranceCreate).toHaveBeenCalledTimes(2);
    // Default (no flag in body) must NOT enter read-only mode.
    expect(mockInvokeClaudeCloud.mock.calls[0][0]).toMatchObject({
      readOnlyTools: false,
    });
  });

  // Inspection Sidekick (P0 #2): the route is the only joint between the
  // client's readOnlyTools flag and claude-cloud's tool restriction — prove
  // it forwards the flag, or the Sidekick silently regains write tools.
  it("forwards readOnlyTools: true from the body to invokeClaudeCloud", async () => {
    mockGetServerSession.mockResolvedValue({
      user: { id: "user-1", email: "test@example.com" },
    } as any);
    mockSessionFindFirst.mockResolvedValue({
      id: "sess-1",
      userId: "user-1",
      inspectionId: "insp-1",
      jurisdiction: "AU",
    });
    mockUtteranceCount.mockResolvedValue(0);
    mockUtteranceFindMany.mockResolvedValue([]);
    mockUtteranceCreate
      .mockResolvedValueOnce({ id: "utt-user-1" })
      .mockResolvedValueOnce({ id: "utt-asst-1" });
    mockInvokeClaudeCloud.mockResolvedValue({
      content: "Two gaps remain. [S500:2021 §9.2.5]",
      clauseRefs: ["[S500:2021 §9.2.5]"],
      confidence: 80,
      toolCalls: [],
      inputTokens: 10,
      outputTokens: 8,
      costAudCents: 1,
    });

    const { POST } = await import("../turn/route");
    const req = makeRequest("POST", "http://localhost/api/live-teacher/turn", {
      sessionId: "sess-1",
      utterance: "What's missing?",
      readOnlyTools: true,
    });

    const res = await POST(req);
    expect(res.status).toBe(200);
    await res.text();

    expect(mockInvokeClaudeCloud).toHaveBeenCalledTimes(1);
    expect(mockInvokeClaudeCloud.mock.calls[0][0]).toMatchObject({
      readOnlyTools: true,
    });
  });

  it("runs an OpenRouter-only workspace on its own key and chosen model (BYOK)", async () => {
    mockGetServerSession.mockResolvedValue({
      user: { id: "user-1", email: "test@example.com" },
    } as any);
    mockResolveWorkspaceAiKey
      .mockRejectedValueOnce(new MockNoWorkspaceKeyError("ANTHROPIC"))
      .mockRejectedValueOnce(new MockNoWorkspaceKeyError("GOOGLE"))
      .mockResolvedValueOnce({ workspaceId: "ws-1", apiKey: "sk-or-test" });
    mockGetProviderCredentials.mockResolvedValueOnce({
      apiKey: "sk-or-test",
      model: "google/gemini-live-1",
    });
    mockSessionFindFirst.mockResolvedValue({
      id: "sess-1",
      userId: "user-1",
      inspectionId: "insp-1",
      jurisdiction: "AU",
    });
    mockUtteranceCount.mockResolvedValue(0);
    mockUtteranceFindMany.mockResolvedValue([]);
    mockUtteranceCreate
      .mockResolvedValueOnce({ id: "utt-user-1" })
      .mockResolvedValueOnce({ id: "utt-asst-1" });
    mockInvokeOpenRouterCloud.mockResolvedValue({
      content: "Bedroom 1: I still need the flooring type.",
      clauseRefs: [],
      confidence: 80,
      toolCalls: [],
      inputTokens: 10,
      outputTokens: 8,
      costAudCents: 0,
    });

    const { POST } = await import("../turn/route");
    const req = makeRequest("POST", "http://localhost/api/live-teacher/turn", {
      sessionId: "sess-1",
      utterance: "What's missing in this room?",
    });

    const res = await POST(req);
    expect(res.status).toBe(200);
    await res.text();

    expect(mockResolveWorkspaceAiKey.mock.calls.map((c) => c[1])).toEqual([
      "ANTHROPIC",
      "GOOGLE",
      "OPENROUTER",
    ]);
    expect(mockInvokeClaudeCloud).not.toHaveBeenCalled();
    expect(mockInvokeOpenRouterCloud).toHaveBeenCalledTimes(1);
    expect(mockInvokeOpenRouterCloud.mock.calls[0][0]).toMatchObject({
      apiKey: "sk-or-test",
      model: "google/gemini-live-1",
    });
  });

  it("prefers the workspace's own Gemini key over OpenRouter, direct to Google", async () => {
    mockGetServerSession.mockResolvedValue({
      user: { id: "user-1", email: "test@example.com" },
    } as any);
    mockResolveWorkspaceAiKey
      .mockRejectedValueOnce(new MockNoWorkspaceKeyError("ANTHROPIC"))
      .mockResolvedValueOnce({ workspaceId: "ws-1", apiKey: "AIza-test" });
    mockGetProviderCredentials.mockResolvedValueOnce({ apiKey: "AIza-test" });
    mockSessionFindFirst.mockResolvedValue({
      id: "sess-1",
      userId: "user-1",
      inspectionId: "insp-1",
      jurisdiction: "AU",
    });
    mockUtteranceCount.mockResolvedValue(0);
    mockUtteranceFindMany.mockResolvedValue([]);
    mockUtteranceCreate
      .mockResolvedValueOnce({ id: "utt-user-1" })
      .mockResolvedValueOnce({ id: "utt-asst-1" });
    mockInvokeGeminiCloud.mockResolvedValue({
      content: "ok",
      clauseRefs: [],
      confidence: 80,
      toolCalls: [],
      inputTokens: 1,
      outputTokens: 1,
      costAudCents: 0,
    });

    const { POST } = await import("../turn/route");
    const res = await POST(
      makeRequest("POST", "http://localhost/api/live-teacher/turn", {
        sessionId: "sess-1",
        utterance: "Walk me through the rooms.",
      }),
    );
    expect(res.status).toBe(200);
    await res.text();

    expect(mockResolveWorkspaceAiKey.mock.calls.map((c) => c[1])).toEqual([
      "ANTHROPIC",
      "GOOGLE",
    ]);
    expect(mockInvokeGeminiCloud).toHaveBeenCalledTimes(1);
    expect(mockInvokeGeminiCloud.mock.calls[0][0]).toMatchObject({ apiKey: "AIza-test" });
    expect(mockInvokeOpenRouterCloud).not.toHaveBeenCalled();
    expect(mockInvokeClaudeCloud).not.toHaveBeenCalled();
  });

  it("keeps an Anthropic workspace on Anthropic and never asks for OpenRouter", async () => {
    mockGetServerSession.mockResolvedValue({
      user: { id: "user-1", email: "test@example.com" },
    } as any);
    mockResolveWorkspaceAiKey.mockResolvedValueOnce({
      workspaceId: "ws-1",
      apiKey: "sk-ant-test",
    });
    mockSessionFindFirst.mockResolvedValue({
      id: "sess-1",
      userId: "user-1",
      inspectionId: "insp-1",
      jurisdiction: "AU",
    });
    mockUtteranceCount.mockResolvedValue(0);
    mockUtteranceFindMany.mockResolvedValue([]);
    mockUtteranceCreate
      .mockResolvedValueOnce({ id: "utt-user-1" })
      .mockResolvedValueOnce({ id: "utt-asst-1" });
    mockInvokeClaudeCloud.mockResolvedValue({
      content: "ok",
      clauseRefs: [],
      confidence: 80,
      toolCalls: [],
      inputTokens: 1,
      outputTokens: 1,
      costAudCents: 0,
    });

    const { POST } = await import("../turn/route");
    const req = makeRequest("POST", "http://localhost/api/live-teacher/turn", {
      sessionId: "sess-1",
      utterance: "hello",
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    await res.text();

    expect(mockResolveWorkspaceAiKey.mock.calls.map((c) => c[1])).toEqual([
      "ANTHROPIC",
    ]);
    expect(mockInvokeOpenRouterCloud).not.toHaveBeenCalled();
    expect(mockInvokeClaudeCloud).toHaveBeenCalledTimes(1);
  });

  // RA-7059 — concurrency race: overlapping /turn POSTs read the same count()
  // and would write colliding turnIndex rows. The @@unique now rejects the
  // duplicate with P2002; the route must re-derive max(turnIndex)+1 and retry
  // so the turn still succeeds with a distinct sequential index.
  it("retries with a distinct index on a P2002 turnIndex collision (RA-7059)", async () => {
    mockGetServerSession.mockResolvedValue({
      user: { id: "user-1", email: "test@example.com" },
    } as any);
    mockSessionFindFirst.mockResolvedValue({
      id: "sess-1",
      userId: "user-1",
      inspectionId: "insp-1",
      jurisdiction: "AU",
    });
    // count() sees 0, so the user turn starts at index 0 — but a concurrent
    // turn already took index 0, so the first insert collides.
    mockUtteranceCount.mockResolvedValue(0);
    mockUtteranceFindMany.mockResolvedValue([]);
    // The session actually reached turnIndex 5, so the retry lands on 6/7.
    mockUtteranceAggregate.mockResolvedValue({ _max: { turnIndex: 5 } });
    const p2002 = new Prisma.PrismaClientKnownRequestError(
      "Unique constraint failed",
      { code: "P2002", clientVersion: "test" },
    );
    mockUtteranceCreate
      .mockRejectedValueOnce(p2002) // user turn @0 collides
      .mockResolvedValueOnce({ id: "utt-user-6" }) // retry @6 succeeds
      .mockResolvedValueOnce({ id: "utt-asst-7" }); // assistant @7 succeeds
    mockInvokeClaudeCloud.mockResolvedValue({
      content: "Category 2 water. [S500:2021 §10.4.1]",
      clauseRefs: ["[S500:2021 §10.4.1]"],
      confidence: 86,
      toolCalls: [],
      inputTokens: 10,
      outputTokens: 8,
      costAudCents: 1,
    });

    const { POST } = await import("../turn/route");
    const req = makeRequest("POST", "http://localhost/api/live-teacher/turn", {
      sessionId: "sess-1",
      utterance: "What is the drying category?",
    });

    const res = await POST(req);
    expect(res.status).toBe(200);
    const text = await res.text();

    // Three create attempts: collided user @0, retried user @6, assistant @7.
    expect(mockUtteranceCreate).toHaveBeenCalledTimes(3);
    expect(mockUtteranceCreate.mock.calls[0][0].data.turnIndex).toBe(0);
    expect(mockUtteranceCreate.mock.calls[1][0].data.turnIndex).toBe(6);
    expect(mockUtteranceCreate.mock.calls[2][0].data.turnIndex).toBe(7);
    // The assistant index follows the user's post-retry index, not turnCount+1.
    expect(mockUtteranceCreate.mock.calls[2][0].data.turnIndex).not.toBe(1);
    // The turn still completes and streams the assistant utterance.
    expect(text).toContain('"type":"done"');
    expect(text).toContain("utt-asst-7");
  });

  // RA-7059 — the schema-level guard the retry relies on must exist.
  it("declares @@unique([sessionId, turnIndex]) on TeacherUtterance (RA-7059)", () => {
    const schema = readFileSync(
      join(process.cwd(), "prisma", "schema.prisma"),
      "utf8",
    );
    const model = schema.slice(
      schema.indexOf("model TeacherUtterance {"),
      schema.indexOf("model TeacherToolCall {"),
    );
    expect(model).toContain("@@unique([sessionId, turnIndex])");
  });

  it("persists a TeacherToolCall and streams a tool_call event when the model uses a tool (RA-1132f)", async () => {
    mockGetServerSession.mockResolvedValue({
      user: { id: "user-1", email: "test@example.com" },
    } as any);
    mockSessionFindFirst.mockResolvedValue({
      id: "sess-1",
      userId: "user-1",
      inspectionId: "insp-1",
      jurisdiction: "AU",
    });
    mockUtteranceCount.mockResolvedValue(0);
    mockUtteranceFindMany.mockResolvedValue([]);
    mockUtteranceCreate
      .mockResolvedValueOnce({ id: "utt-user-1" })
      .mockResolvedValueOnce({ id: "utt-asst-1" });
    mockToolCallCreate.mockResolvedValue({ id: "tc-1" });
    mockInvokeClaudeCloud.mockResolvedValue({
      content: "Logged 45% MC in the bathroom. [S500:2021 §10.5]",
      clauseRefs: ["[S500:2021 §10.5]"],
      confidence: 88,
      toolCalls: [
        {
          name: "take_reading",
          args: { inspectionId: "insp-1", location: "Bathroom" },
          id: "tu_1",
          result: { id: "mr_1", value: 45 },
          durationMs: 12,
        },
      ],
      inputTokens: 30,
      outputTokens: 20,
      costAudCents: 3,
    });

    const { POST } = await import("../turn/route");
    const req = makeRequest("POST", "http://localhost/api/live-teacher/turn", {
      sessionId: "sess-1",
      utterance: "Bathroom drywall reads 45 percent",
    });
    const res = await POST(req);
    const text = await res.text();

    // A TeacherToolCall row is persisted, linked to the assistant utterance.
    expect(mockToolCallCreate).toHaveBeenCalledTimes(1);
    const toolData = mockToolCallCreate.mock.calls[0][0].data;
    expect(toolData.toolName).toBe("take_reading");
    expect(toolData.utteranceId).toBe("utt-asst-1");
    expect(toolData.result).toEqual({ id: "mr_1", value: 45 });

    // A tool_call SSE event is streamed, before the token event.
    expect(text).toContain('"type":"tool_call"');
    expect(text).toContain("take_reading");
    expect(text.indexOf('"type":"tool_call"')).toBeLessThan(
      text.indexOf('"type":"token"'),
    );
    expect(text).toContain('"type":"done"');
  });

  it("emits tool_proposal + a proposed audit row (no write) for a confirm-required tool (RA-1132f-3)", async () => {
    mockGetServerSession.mockResolvedValue({
      user: { id: "user-1", email: "test@example.com" },
    } as any);
    mockSessionFindFirst.mockResolvedValue({
      id: "sess-1",
      userId: "user-1",
      inspectionId: "insp-1",
      jurisdiction: "AU",
    });
    mockUtteranceCount.mockResolvedValue(0);
    mockUtteranceFindMany.mockResolvedValue([]);
    mockUtteranceCreate
      .mockResolvedValueOnce({ id: "utt-user-1" })
      .mockResolvedValueOnce({ id: "utt-asst-1" });
    mockToolCallCreate.mockResolvedValue({ id: "tc-prop-1" });
    mockInvokeClaudeCloud.mockResolvedValue({
      content: "I've flagged an asbestos hazard for your confirmation.",
      clauseRefs: [],
      confidence: 80,
      toolCalls: [
        {
          name: "flag_whs_hazard",
          args: { inspectionId: "insp-1", hazardType: "asbestos", severity: "HIGH" },
          id: "tu_1",
          proposed: true,
        },
      ],
      inputTokens: 10,
      outputTokens: 8,
      costAudCents: 1,
    });

    const { POST } = await import("../turn/route");
    const req = makeRequest("POST", "http://localhost/api/live-teacher/turn", {
      sessionId: "sess-1",
      utterance: "There's asbestos here",
    });
    const res = await POST(req);
    const text = await res.text();

    expect(text).toContain('"type":"tool_proposal"');
    expect(text).toContain("flag_whs_hazard");
    expect(text).not.toContain('"type":"tool_call"');
    // The audit row is marked proposed; no compliance write happened.
    const toolData = mockToolCallCreate.mock.calls[0][0].data;
    expect(toolData.toolName).toBe("flag_whs_hazard");
    expect(toolData.result).toEqual({ proposed: true });
  });

  it("5. streams the real cloud client output — no canned stub string", async () => {
    mockGetServerSession.mockResolvedValue({
      user: { id: "user-1", email: "test@example.com" },
    } as any);
    mockSessionFindFirst.mockResolvedValue({
      id: "sess-1",
      userId: "user-1",
      inspectionId: "insp-1",
      jurisdiction: "NZ",
    });
    mockUtteranceCount.mockResolvedValue(2);
    // Prior conversation history is passed to the client (not the current turn).
    // Returned newest-first; the route reverses to chronological order.
    mockUtteranceFindMany.mockResolvedValue([
      { role: "assistant", content: "Kia ora", clauseRefs: [] },
      { role: "user", content: "Hi", clauseRefs: [] },
    ]);
    mockUtteranceCreate
      .mockResolvedValueOnce({ id: "utt-user-2" })
      .mockResolvedValueOnce({ id: "utt-asst-2" });
    mockInvokeClaudeCloud.mockResolvedValue({
      content: "Use NZBS E2 guidance here. [NZBS E2 §3.1]",
      clauseRefs: ["[NZBS E2 §3.1]"],
      confidence: 92,
      toolCalls: [],
      inputTokens: 20,
      outputTokens: 12,
      costAudCents: 2,
    });

    const { POST } = await import("../turn/route");
    const req = makeRequest("POST", "http://localhost/api/live-teacher/turn", {
      sessionId: "sess-1",
      utterance: "What standard applies?",
    });

    const res = await POST(req);
    const text = await res.text();

    // Real model content is streamed; the RA-1132g placeholder is gone.
    expect(text).toContain("NZBS E2 guidance");
    expect(text).not.toContain("cloud client lands in RA-1132g");

    // Client was called with assembled context (jurisdiction from session) and
    // prior history (2 turns), and the current utterance.
    expect(mockInvokeClaudeCloud).toHaveBeenCalledTimes(1);
    const callArg = mockInvokeClaudeCloud.mock.calls[0][0];
    expect(callArg.context.jurisdiction).toBe("NZ");
    expect(callArg.context.inspectionId).toBe("insp-1");
    expect(callArg.history).toHaveLength(2);
    expect(callArg.userUtterance).toBe("What standard applies?");

    // Confidence (0–100 from client) is normalised to 0..1 before persisting.
    const assistantCreate = mockUtteranceCreate.mock.calls.find(
      ([arg]) => arg?.data?.role === "assistant",
    );
    expect(assistantCreate?.[0].data.confidence).toBeCloseTo(0.92, 5);
  });
});

describe("GET /api/live-teacher/audit/[sessionId]", () => {
  beforeEach(() => vi.clearAllMocks());

  it("5. returns 403 when requester is not the session owner", async () => {
    mockGetServerSession.mockResolvedValue({
      user: { id: "other-user", role: "USER", email: "other@example.com" },
    } as any);
    // Session belongs to a different user
    mockSessionFindUnique.mockResolvedValue({
      id: "sess-1",
      userId: "owner-user",
      startedAt: new Date(),
      endedAt: null,
      totalCostAudCents: 0,
      jurisdiction: "AU",
      deviceOs: "web",
    });

    // verifyAdminFromDb returns a forbidden response for non-admin
    const { verifyAdminFromDb } = await import("@/lib/admin-auth");
    vi.mocked(verifyAdminFromDb).mockResolvedValue({
      response: new Response(JSON.stringify({ error: "Forbidden" }), {
        status: 403,
      }),
    });

    const { GET } = await import("../audit/[sessionId]/route");
    const req = makeRequest(
      "GET",
      "http://localhost/api/live-teacher/audit/sess-1",
    );

    const res = await GET(req, {
      params: Promise.resolve({ sessionId: "sess-1" }),
    });
    expect(res.status).toBe(403);
    const json = await res.json();
    expect(json.error.message).toBe("Forbidden");
  });
});
