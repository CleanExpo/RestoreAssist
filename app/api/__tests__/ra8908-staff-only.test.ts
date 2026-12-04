/**
 * RA-8908: the quality check and the batch vectorise routes spend a platform
 * AI key, so only the platform support allow-list may run them. Role ADMIN is
 * every self-registered business owner and is not enough.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { runGateCheck, embedText, queryRaw } = vi.hoisted(() => ({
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
});
