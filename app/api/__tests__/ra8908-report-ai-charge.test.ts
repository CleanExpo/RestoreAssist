/**
 * RA-8908: every report action that may spend the platform key takes one report
 * credit before the AI call.
 *
 * The routes, the key resolver, the grant and the credit functions are real.
 * Only the database (see the trial world stub), the session, the model calls
 * and unrelated side effects are replaced. Each model stub records the balance
 * it was called with, so "charged first" is measured at the moment of spend.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  PLATFORM_PLACEHOLDER,
  credits,
  resetWorld,
  world,
} from "@/tests/stubs/ra8908-trial-world";

const spends: Array<{ apiKey: string; creditsAtCall: number }> = [];
const embeddings: Array<string | null> = [];
let aiFails = false;
let ownKey: string | null = null;

function spend(apiKey: string) {
  spends.push({ apiKey, creditsAtCall: credits() });
}

vi.mock("@/lib/prisma", async () => ({
  prisma: (await import("@/tests/stubs/ra8908-trial-world")).prismaStub,
}));
vi.mock("next-auth", () => ({
  getServerSession: async () => ({
    user: { id: "owner-1", role: "ADMIN", name: "Taylor" },
  }),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: async () => null }));
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: async (
    request: Request,
    _userId: string,
    handler: (raw: string) => unknown,
  ) => handler(await request.text()),
}));
vi.mock("@/lib/analytics/track", () => ({
  track: async () => {},
  isFirstTime: async () => false,
}));
vi.mock("@/lib/analytics/first-report-saved", () => ({
  recordFirstReportSaved: async () => {},
}));
vi.mock("@/lib/trial-handling", () => ({
  checkAndUpdateTrialStatus: async () => false,
}));
vi.mock("@/lib/services/integrations/ai-connections", () => ({
  listConfiguredAiConnections: async () => ({
    workspaceId: "ws-1",
    connections: ownKey
      ? [{ id: "c1", provider: "ANTHROPIC", status: "ACTIVE" }]
      : [],
  }),
}));
vi.mock("@/lib/workspace/provider-connections", () => ({
  getWorkspaceForUser: async () => null,
  getProviderApiKey: async () => ownKey,
  getProviderCredentials: async () => null,
  listProviderConnections: async () => [],
  hasActiveOperatingProviderConnection: async () => Boolean(ownKey),
  META_API_BASE_URL: "http://localhost/unused",
  META_DEFAULT_CHAT_MODEL: "unused",
}));
vi.mock("@/lib/auth/redact-money", () => ({
  moneySafe: async (_session: unknown, value: unknown) => value,
  canSeeMoney: async () => true,
}));
vi.mock("@/lib/organization-credits", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/lib/organization-credits")>();
  const { prismaStub } = await import("@/tests/stubs/ra8908-trial-world");
  return {
    ...real,
    resourceBillsToCaller: async () => true,
    getEffectiveSubscriptionForResource: async () =>
      prismaStub.user.findUnique({ where: { id: "owner-1" } }),
  };
});
vi.mock("@/lib/anthropic", () => ({
  generateDetailedReport: async (_input: unknown, apiKey: string) => {
    spend(apiKey);
    if (aiFails) throw new Error("model failed");
    return "detail";
  },
}));
vi.mock("@/lib/reports/report-equipment-response", () => ({
  withCurrentEquipment: async (report: unknown) => report,
}));
vi.mock("@/lib/services/ai/generate-enhanced-report", async (importOriginal) => {
  const real =
    await importOriginal<
      typeof import("@/lib/services/ai/generate-enhanced-report")
    >();
  return {
    ...real,
    generateEnhancedReport: async ({ apiKey }: { apiKey: string }) => {
      spend(apiKey);
      return aiFails
        ? { ok: false, reason: "API_ERROR" }
        : { ok: true, data: { enhancedReport: "enhanced" } };
    },
  };
});
vi.mock("@/lib/services/ai/generate-client-summary", () => ({
  generateClientSummaryService: async ({ apiKey }: { apiKey: string }) => {
    spend(apiKey);
    return aiFails
      ? { ok: false, reason: "API_ERROR" }
      : { ok: true, data: { summary: "summary", fellBack: false, attempts: 1 } };
  },
}));
vi.mock("@/lib/standards-retrieval", () => ({
  retrieveRelevantStandards: async (_query: unknown, apiKey: string) => {
    spend(apiKey);
    return { documents: [], summary: "", degraded: false };
  },
  buildStandardsContextPrompt: () => "",
}));
vi.mock("@/lib/rag/retrieve", () => ({
  retrieveForCitation: async (_query: string, opts: { apiKey: string | null }) => {
    embeddings.push(opts.apiKey);
    return [];
  },
  retrieveForReasoning: async (
    _query: string,
    opts: { apiKey: string | null },
  ) => {
    embeddings.push(opts.apiKey);
    return [];
  },
  formatChunksAsContext: () => "",
}));
vi.mock("@/lib/knowledge", () => ({ expandContext: async () => null }));
vi.mock("@/app/api/reports/generate-inspection-report/provider", () => ({
  resolveReportProvider: async () => null,
}));
vi.mock("@/lib/ai-provider", () => ({
  getLatestAIIntegration: async () => null,
  providerForKey: () => null,
  callAIProvider: async ({ apiKey }: { apiKey: string }) => {
    spend(apiKey);
    if (aiFails) throw new Error("model failed");
    return "narrative";
  },
}));

import { POST as createReport } from "@/app/api/reports/route";
import { POST as generateEnhanced } from "@/app/api/reports/generate-enhanced/route";
import { POST as generateInspection } from "@/app/api/reports/generate-inspection-report/route";
import { POST as clientSummary } from "@/app/api/reports/[id]/client-summary/route";

const post = (path: string, body: unknown) =>
  new NextRequest(`http://localhost${path}`, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });

const SURFACES = [
  {
    name: "report create",
    call: () =>
      createReport(
        post("/api/reports", {
          title: "T",
          clientName: "C",
          propertyAddress: "1 Test Street",
          waterCategory: "Category 1",
          waterClass: "Class 1",
        }),
      ),
    ok: 201,
    // A failed model call still saves the report, so the credit pays for it.
    failure: () => {
      world.failReportWrites = true;
    },
  },
  {
    name: "generate enhanced, new report",
    call: () =>
      generateEnhanced(
        post("/api/reports/generate-enhanced", { technicianNotes: "wet floor" }),
      ),
    ok: 200,
    failure: () => {
      aiFails = true;
    },
  },
  {
    name: "generate enhanced, existing report",
    call: () =>
      generateEnhanced(
        post("/api/reports/generate-enhanced", {
          technicianNotes: "wet floor",
          reportId: "report-1",
        }),
      ),
    ok: 200,
    failure: () => {
      world.failReportWrites = true;
    },
  },
  {
    name: "optimised inspection report",
    call: () =>
      generateInspection(
        post("/api/reports/generate-inspection-report", {
          reportId: "report-1",
          reportType: "optimised",
        }),
      ),
    ok: 200,
    failure: () => {
      aiFails = true;
    },
  },
  {
    name: "client summary",
    call: () =>
      clientSummary(post("/api/reports/report-1/client-summary", {}), {
        params: Promise.resolve({ id: "report-1" }),
      }),
    ok: 200,
    failure: () => {
      aiFails = true;
    },
  },
] as const;

beforeEach(() => {
  vi.stubEnv("ANTHROPIC_API_KEY", PLATFORM_PLACEHOLDER);
  resetWorld();
  spends.length = 0;
  embeddings.length = 0;
  aiFails = false;
  ownKey = null;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe.each(SURFACES)("$name on the platform key", (surface) => {
  it("has taken exactly one credit before the first AI call", async () => {
    const response = await surface.call();
    expect(response.status).toBe(surface.ok);
    expect(spends.length).toBeGreaterThan(0);
    for (const call of spends) {
      expect(call).toEqual({ apiKey: PLATFORM_PLACEHOLDER, creditsAtCall: 4 });
    }
    expect(credits()).toBe(4);
  });

  it("succeeds on the last credit", async () => {
    resetWorld({ creditsRemaining: 1 });
    const response = await surface.call();
    expect(response.status).toBe(surface.ok);
    expect(credits()).toBe(0);
  });

  it("makes no AI call with no credit left", async () => {
    resetWorld({ creditsRemaining: 0 });
    const response = await surface.call();
    expect(response.status).toBe(402);
    expect(spends).toEqual([]);
    expect(credits()).toBe(0);
  });

  it("returns the credit exactly once when nothing is delivered", async () => {
    surface.failure();
    const response = await surface.call();
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(credits()).toBe(5);
    expect(world.users.get("owner-1")!.totalCreditsUsed).toBe(0);
  });
});

describe("what is refused before any credit or call", () => {
  it("an unknown report id on generate enhanced", async () => {
    const response = await generateEnhanced(
      post("/api/reports/generate-enhanced", {
        technicianNotes: "wet floor",
        reportId: "someone-elses",
      }),
    );
    expect(response.status).toBe(404);
    expect(spends).toEqual([]);
    expect(credits()).toBe(5);
  });

  it("a report id that is not text on generate enhanced", async () => {
    const response = await generateEnhanced(
      post("/api/reports/generate-enhanced", {
        technicianNotes: "wet floor",
        reportId: { not: "report-1" },
      }),
    );
    expect(response.status).toBe(400);
    expect(spends).toEqual([]);
    expect(credits()).toBe(5);
  });
});

describe("a business with its own key", () => {
  it("client summary keeps its existing single trial charge", async () => {
    ownKey = "sk-ant-fake-own-placeholder";
    const response = await SURFACES[4].call();
    expect(response.status).toBe(200);
    expect(spends).toEqual([{ apiKey: ownKey, creditsAtCall: 4 }]);
    expect(credits()).toBe(4);
  });

  it("optimised report takes no platform credit", async () => {
    ownKey = "sk-ant-fake-own-placeholder";
    const response = await SURFACES[3].call();
    expect(response.status).toBe(200);
    expect(spends.every((c) => c.apiKey === ownKey)).toBe(true);
    expect(credits()).toBe(5);
    // No OpenAI key of its own, so no embedding lookup is paid for by anyone.
    expect(embeddings.every((key) => key === null)).toBe(true);
  });
});
