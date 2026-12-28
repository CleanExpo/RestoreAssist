/**
 * RA-8908: the analytics narrative marks a missing-key refusal so the card that
 * loads by itself can show it quietly.
 */
import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({
  getServerSession: async () => ({ user: { id: "owner-1", role: "ADMIN" } }),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: async () => null }));
vi.mock("@/lib/prisma", () => {
  const aggregate = async () => ({ _count: { _all: 0 }, _max: { updatedAt: null } });
  const prisma = {
    $transaction: (run: (tx: unknown) => unknown) => run(prisma),
    user: { findUnique: async () => ({ subscriptionStatus: "TRIAL" }) },
    report: { findMany: async () => [], aggregate },
    estimate: { aggregate },
    client: { aggregate },
  };
  return { prisma };
});
vi.mock("@/lib/billing/subscription-gate", () => ({
  hasActiveSubscription: async () => true,
}));
vi.mock("@/lib/ai/resolve-workspace-ai-key", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/lib/ai/resolve-workspace-ai-key")>();
  return {
    ...real,
    resolveWorkspaceAiKey: async () => {
      throw new real.NoWorkspaceKeyError("ANTHROPIC");
    },
  };
});

import { GET } from "@/app/api/analytics/narrative/route";

describe("analytics narrative without an own key", () => {
  it("answers 402 with the add-your-key message and a code", async () => {
    const response = await GET(
      new NextRequest("http://localhost/api/analytics/narrative?period=month"),
    );
    expect(response.status).toBe(402);
    expect(await response.json()).toEqual({
      error: expect.stringContaining("Add your own key"),
      code: "AI_KEY_REQUIRED",
    });
  });
});
