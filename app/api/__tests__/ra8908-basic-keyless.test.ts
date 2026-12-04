/**
 * RA-8908: Basic and Enhanced inspection reports are built from stored data.
 * They resolve no AI key and make no AI or standards lookup, so a new trial can
 * produce its first report without a key, including after the last credit was
 * taken at initial entry.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  PLATFORM_PLACEHOLDER,
  credits,
  resetWorld,
  world,
} from "@/tests/stubs/ra8908-trial-world";

const touched = vi.fn();

vi.mock("@/lib/prisma", async () => ({
  prisma: (await import("@/tests/stubs/ra8908-trial-world")).prismaStub,
}));
vi.mock("next-auth", () => ({
  getServerSession: async () => ({ user: { id: "owner-1", role: "ADMIN" } }),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: async () => null }));
vi.mock("@/lib/auth/redact-money", () => ({
  moneySafe: async (_session: unknown, value: unknown) => value,
}));
vi.mock("@/lib/ai/resolve-workspace-ai-key", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/lib/ai/resolve-workspace-ai-key")>();
  return {
    ...real,
    resolveWorkspaceAiKey: async () => {
      touched("resolver");
      throw new real.NoWorkspaceKeyError("ANTHROPIC");
    },
  };
});
vi.mock("@/lib/ai/report-ai-key", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/ai/report-ai-key")>();
  return {
    ...real,
    takeReportAiKey: async () => {
      touched("grant");
      throw new Error("no key may be taken for this depth");
    },
  };
});
vi.mock("@/app/api/reports/generate-inspection-report/provider", () => ({
  resolveReportProvider: async () => {
    touched("provider store");
    return null;
  },
}));
vi.mock("@/lib/ai-provider", () => ({
  getLatestAIIntegration: async () => {
    touched("legacy store");
    return null;
  },
  providerForKey: () => null,
  callAIProvider: async () => {
    touched("model");
    return "";
  },
}));
vi.mock("@/lib/standards-retrieval", () => ({
  retrieveRelevantStandards: async () => {
    touched("standards");
    return { documents: [] };
  },
  buildStandardsContextPrompt: () => "",
}));
vi.mock("@/lib/rag/retrieve", () => ({
  retrieveForCitation: async () => {
    touched("embedding");
    return [];
  },
  retrieveForReasoning: async () => {
    touched("embedding");
    return [];
  },
  formatChunksAsContext: () => "",
}));

import { POST } from "@/app/api/reports/generate-inspection-report/route";

const generate = (reportType?: string) =>
  POST(
    new NextRequest("http://localhost/api/reports/generate-inspection-report", {
      method: "POST",
      body: JSON.stringify({ reportId: "report-1", reportType }),
      headers: { "Content-Type": "application/json" },
    }),
  );

beforeEach(() => {
  vi.stubEnv("ANTHROPIC_API_KEY", PLATFORM_PLACEHOLDER);
  touched.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe.each([undefined, "basic", "enhanced"])("report type %s", (type) => {
  it.each([5, 0])(
    "is saved with %i credits left, touching no key, model or lookup",
    async (balance) => {
      resetWorld({ creditsRemaining: balance });
      const response = await generate(type);
      expect(response.status).toBe(200);
      expect(world.reports.get("report-1")!.detailedReport).toBeTruthy();
      expect(touched).not.toHaveBeenCalled();
      expect(credits()).toBe(balance);
    },
  );

  it("is saved with no platform key configured at all", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    resetWorld({ creditsRemaining: 0 });
    expect((await generate(type)).status).toBe(200);
    expect(touched).not.toHaveBeenCalled();
  });
});
