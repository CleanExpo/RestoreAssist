/**
 * RA-8908: the quality check and the batch vectorise routes spend a platform
 * AI key, so only the platform support allow-list may run them. Role ADMIN is
 * every self-registered business owner and is not enough.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { runGateCheck, embedText, queryRaw, retrieve } = vi.hoisted(() => ({
  retrieve: vi.fn(async () => []),
  runGateCheck: vi.fn(async () => ({ decision: "FLAG" })),
  embedText: vi.fn(async () => [0]),
  queryRaw: vi.fn(async () => [{ count: BigInt(0) }]),
}));

vi.mock("next-auth", () => ({
  getServerSession: async () => ({ user: { id: "owner-1", role: "ADMIN" } }),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: async () => ({
        id: "owner-1",
        role: "ADMIN",
        organizationId: null,
      }),
    },
    $queryRaw: (...a: unknown[]) => queryRaw(...(a as [])),
  },
}));
vi.mock("@/lib/harness/gate-check", () => ({ runGateCheck }));
// What happens if a licensor ever permits it. The shipped setting is off:
// lib/standards/__tests__/ai-use-policy.test.ts.
vi.mock("@/lib/standards/ai-use-policy", () => ({
  STANDARDS_TEXT_TO_AI_PERMITTED: true,
  STANDARDS_TEXT_BLOCKED_MESSAGE: "blocked",
}));
vi.mock("@/lib/rag/retrieve", () => ({
  retrieveForCitation: retrieve,
  retrieveForReasoning: retrieve,
}));
vi.mock("@/lib/ai/embeddings", () => ({
  embedText,
  buildJobEmbeddingText: () => "",
}));
vi.mock("@/lib/billing/subscription-gate", () => ({
  hasActiveSubscription: async () => true,
}));
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: async (
    request: Request,
    _userId: string,
    handler: (raw: string) => unknown,
  ) => handler(await request.text()),
}));

import { GET as probe } from "@/app/api/admin/rag/probe/route";
import { POST as gateCheck } from "@/app/api/harness/gate-check/route";
import { POST as vectorise } from "@/app/api/admin/vectorise/route";

const post = (path: string, body: unknown) =>
  new NextRequest(`http://localhost${path}`, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });

const runGate = () =>
  gateCheck(
    post("/api/harness/gate-check", {
      projectKey: "p",
      taskDescription: "d",
      taskOutput: "o",
    }),
  );
const runVectorise = () => vectorise(post("/api/admin/vectorise", {}));
const runProbe = () =>
  probe(new NextRequest("http://localhost/api/admin/rag/probe?q=mould"));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("OPENAI_API_KEY", "sk-fake-placeholder-not-a-key");
  vi.stubEnv("PLATFORM_SUPPORT_USER_IDS", "someone-else");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("a business administrator who is not platform support", () => {
  it("cannot run the quality check", async () => {
    expect((await runGate()).status).toBe(403);
    expect(runGateCheck).not.toHaveBeenCalled();
  });

  it("cannot run batch vectorise", async () => {
    expect((await runVectorise()).status).toBe(403);
    expect(queryRaw).not.toHaveBeenCalled();
    expect(embedText).not.toHaveBeenCalled();
  });
});

describe("platform support", () => {
  beforeEach(() => {
    vi.stubEnv("PLATFORM_SUPPORT_USER_IDS", "owner-1");
  });

  it("can run the quality check", async () => {
    expect((await runGate()).status).toBe(200);
    expect(runGateCheck).toHaveBeenCalledTimes(1);
  });

  it("can run batch vectorise", async () => {
    expect((await runVectorise()).status).toBe(200);
    expect(queryRaw).toHaveBeenCalled();
  });

  it("can probe the standards search", async () => {
    expect((await runProbe()).status).toBe(200);
    expect(retrieve).toHaveBeenCalledTimes(2);
  });

  it("is told when the standards search has no key, not shown no results", async () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    expect((await runProbe()).status).toBe(503);
    expect(retrieve).not.toHaveBeenCalled();
  });
});
