/**
 * RA-8908, founder ruling "No, own key only": a free-trial business with no AI
 * key of its own makes no AI report on the platform key. The four report
 * actions refuse it before any AI call, the platform key is never read, and no
 * report credit moves. With its own key, credits behave as before.
 *
 * Self-contained on purpose: it imports nothing this change added, so the same
 * file runs against the base commit.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

type Row = Record<string, any>;

const h = vi.hoisted(() => {
  const state = {
    users: new Map<string, any>(),
    reports: new Map<string, any>(),
    foundingGrant: false,
    ownKey: null as string | null,
    modelCalls: [] as Array<{ model: string; apiKey: unknown }>,
  };
  const spend = (model: string, apiKey: unknown) => {
    state.modelCalls.push({ model, apiKey });
  };
  const matches = (row: any, where: any): boolean =>
    Object.entries(where).every(([field, rule]: [string, any]) => {
      const value = row[field];
      if (rule === null || typeof rule !== "object" || rule instanceof Date) {
        return value === rule;
      }
      return Object.entries(rule).every(([op, bound]: [string, any]) => {
        if (op === "gte") return value != null && value >= bound;
        if (op === "gt") return value != null && value > bound;
        if (op === "lt") return value != null && value < bound;
        throw new Error(`unsupported operator ${op}`);
      });
    });
  const apply = (row: any, data: any) => {
    for (const [field, change] of Object.entries<any>(data)) {
      if (change && typeof change === "object" && !(change instanceof Date)) {
        if ("increment" in change) row[field] += change.increment;
        else if ("decrement" in change) row[field] -= change.decrement;
        else row[field] = change;
      } else row[field] = change;
    }
  };
  const findReport = async ({ where }: any) => {
    const row = state.reports.get(where.id);
    if (!row || (where.userId && row.userId !== where.userId)) return null;
    return { ...row };
  };
  const prisma: any = {
    user: {
      findUnique: async ({ where }: any) => {
        const row = state.users.get(where.id);
        return row ? { ...row } : null;
      },
      updateMany: async ({ where, data }: any) => {
        const rows = [...state.users.values()].filter((r) => matches(r, where));
        rows.forEach((r) => apply(r, data));
        return { count: rows.length };
      },
      update: async ({ where, data }: any) => {
        const row = state.users.get(where.id);
        apply(row, data);
        return { ...row };
      },
    },
    report: {
      findUnique: findReport,
      findFirst: findReport,
      count: async () => state.reports.size,
      create: async ({ data }: any) => {
        const row = { id: `report-${state.reports.size + 1}`, ...data };
        state.reports.set(row.id, row);
        return { ...row };
      },
      update: async ({ where, data }: any) => {
        const row = state.reports.get(where.id);
        apply(row, data);
        return { ...row };
      },
    },
    inspection: { findUnique: async () => null },
    // No Founding Trial grant event: only the complimentary row decides here.
    subscriptionEvent: { findFirst: async () => null },
    featureEntitlement: {
      findFirst: async () =>
        state.foundingGrant ? { id: "founding-grant" } : null,
    },
    addonPurchase: { findMany: async () => [] },
    // No legacy integration either.
    integration: { findFirst: async () => null, findMany: async () => [] },
    $queryRaw: async () => [],
    $transaction: async (work: (tx: any) => unknown) => work(prisma),
  };
  return { state, spend, prisma };
});

vi.mock("@/lib/prisma", () => ({ prisma: h.prisma }));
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
    connections: h.state.ownKey
      ? [{ id: "c1", provider: "ANTHROPIC", status: "ACTIVE" }]
      : [],
  }),
}));
vi.mock("@/lib/workspace/provider-connections", () => ({
  getWorkspaceForUser: async () => null,
  getProviderApiKey: async () => h.state.ownKey,
  getProviderCredentials: async () =>
    h.state.ownKey ? { apiKey: h.state.ownKey } : null,
  listProviderConnections: async () => [],
  hasActiveOperatingProviderConnection: async () => Boolean(h.state.ownKey),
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
  return {
    ...real,
    resourceBillsToCaller: async () => true,
    getEffectiveSubscriptionForResource: async () =>
      h.prisma.user.findUnique({ where: { id: "owner-1" } }),
  };
});
vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    constructor(options?: { apiKey?: unknown }) {
      h.spend("anthropic-sdk-client", options?.apiKey);
    }
  },
}));
vi.mock("openai", () => ({
  default: class {
    constructor(options?: { apiKey?: unknown }) {
      h.spend("openai-sdk-client", options?.apiKey);
    }
  },
}));
vi.mock("@/lib/anthropic", () => ({
  generateDetailedReport: async (_input: unknown, apiKey: string) => {
    h.spend("detailed-report", apiKey);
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
      h.spend("enhanced-report", apiKey);
      return { ok: true, data: { enhancedReport: "enhanced" } };
    },
  };
});
vi.mock("@/lib/services/ai/generate-client-summary", () => ({
  generateClientSummaryService: async ({ apiKey }: { apiKey: string }) => {
    h.spend("client-summary", apiKey);
    return { ok: true, data: { summary: "s", fellBack: false, attempts: 1 } };
  },
}));
vi.mock("@/lib/standards-retrieval", () => ({
  retrieveRelevantStandards: async (_query: unknown, apiKey: string) => {
    h.spend("standards", apiKey);
    return { documents: [], summary: "", degraded: false };
  },
  buildStandardsContextPrompt: () => "",
}));
vi.mock("@/lib/rag/retrieve", () => ({
  retrieveForCitation: async (_q: string, opts?: { apiKey?: string | null }) => {
    if (opts?.apiKey !== null) h.spend("citation-embedding", opts?.apiKey);
    return [];
  },
  retrieveForReasoning: async (_q: string, opts?: { apiKey?: string | null }) => {
    if (opts?.apiKey !== null) h.spend("reasoning-embedding", opts?.apiKey);
    return [];
  },
  formatChunksAsContext: () => "",
}));
vi.mock("@/lib/knowledge", () => ({ expandContext: async () => null }));
vi.mock("@/lib/ai-provider", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/ai-provider")>();
  return {
    ...real,
    callAIProvider: async ({ apiKey }: { apiKey: string }) => {
      h.spend("provider-call", apiKey);
      return "narrative";
    },
  };
});

import { POST as createReport } from "@/app/api/reports/route";
import { POST as generateEnhanced } from "@/app/api/reports/generate-enhanced/route";
import { POST as generateInspection } from "@/app/api/reports/generate-inspection-report/route";
import { POST as clientSummary } from "@/app/api/reports/[id]/client-summary/route";
import { GET as checkCredits } from "@/app/api/reports/check-credits/route";
import { PAID_BASE_PLAN_MESSAGE } from "@/lib/billing/paid-base-plan-copy";

const PLATFORM = {
  ANTHROPIC_API_KEY: "sk-ant-fake-placeholder-not-a-key",
  OPENAI_API_KEY: "fake-openai-placeholder-not-a-key",
} as const;
const OWN = "sk-ant-fake-own-placeholder";

const post = (path: string, body: unknown) =>
  new NextRequest(`http://localhost${path}`, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });

/** Every read of a platform AI key while `run` is going. */
async function watchingPlatformKeys<T>(run: () => Promise<T>) {
  const reads = new Set<string>();
  const real = process.env;
  process.env = new Proxy(real, {
    get(target, name) {
      if (typeof name === "string" && Object.hasOwn(PLATFORM, name)) {
        reads.add(name);
      }
      return Reflect.get(target, name);
    },
  });
  try {
    return { result: await run(), reads: [...reads].sort() };
  } finally {
    process.env = real;
  }
}

function reset(creditsRemaining = 5) {
  const { state } = h;
  state.users.clear();
  state.reports.clear();
  state.modelCalls.length = 0;
  state.ownKey = null;
  state.foundingGrant = false;
  state.users.set("owner-1", {
    id: "owner-1",
    name: "Taylor",
    email: "taylor@example.test",
    role: "ADMIN",
    organizationId: null,
    organization: null,
    managedById: null,
    subscriptionStatus: "TRIAL",
    subscriptionPlan: null,
    creditsRemaining,
    totalCreditsUsed: 0,
    monthlyReportsUsed: 0,
    monthlyResetDate: null,
    addonReports: 0,
    lifetimeAccess: false,
    trialEndsAt: new Date("2099-01-01"),
    pricingConfig: null,
  });
  state.reports.set("report-1", {
    id: "report-1",
    userId: "owner-1",
    createdAt: new Date("2026-01-01"),
    propertyPostcode: "4000",
    propertyAddress: "1 Test Street",
    reportDepthLevel: "Enhanced",
    technicianReportAnalysis: null,
    tier1Responses: null,
    tier2Responses: null,
    tier3Responses: null,
    psychrometricAssessment: null,
    scopeAreas: null,
    equipmentSelection: null,
    moistureReadings: null,
    clientSummaryCache: null,
    clientSummaryCachedAt: null,
    client: { company: "Acme", name: "Pat" },
    inspection: null,
    authorityForms: [],
  });
}

const owner = () => h.state.users.get("owner-1") as Row;

const ACTIONS = [
  {
    name: "report create",
    paidDepth: false,
    ownKeyCredits: 4,
    ok: 201,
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
  },
  {
    name: "generate enhanced, new report",
    paidDepth: true,
    ownKeyCredits: 4,
    ok: 200,
    call: () =>
      generateEnhanced(
        post("/api/reports/generate-enhanced", { technicianNotes: "wet floor" }),
      ),
  },
  {
    name: "generate enhanced, existing report",
    paidDepth: true,
    ownKeyCredits: 5,
    ok: 200,
    call: () =>
      generateEnhanced(
        post("/api/reports/generate-enhanced", {
          technicianNotes: "wet floor",
          reportId: "report-1",
        }),
      ),
  },
  {
    name: "optimised inspection report",
    paidDepth: true,
    ownKeyCredits: 5,
    ok: 200,
    call: () =>
      generateInspection(
        post("/api/reports/generate-inspection-report", {
          reportId: "report-1",
          reportType: "optimised",
        }),
      ),
  },
  {
    name: "client summary",
    paidDepth: false,
    ownKeyCredits: 4,
    ok: 200,
    call: () =>
      clientSummary(post("/api/reports/report-1/client-summary", {}), {
        params: Promise.resolve({ id: "report-1" }),
      }),
  },
];

const TRIALS = [
  { trial: "ordinary trial", foundingGrant: false },
  { trial: "founding-grant trial", foundingGrant: true },
];

beforeEach(() => {
  for (const [name, value] of Object.entries(PLATFORM)) vi.stubEnv(name, value);
  reset();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe.each(TRIALS)("$trial with no AI key of its own", ({ foundingGrant }) => {
  beforeEach(() => {
    h.state.foundingGrant = foundingGrant;
  });

  // An unchanged-behaviour control also passes on the base commit: it pins what
  // this change must not alter, and is not evidence that the change works.
  it.each(
    ACTIONS.map((a) => ({
      ...a,
      kind:
        !foundingGrant && a.paidDepth
          ? " [unchanged control: the paid-plan gate refuses first]"
          : "",
    })),
  )(
    "$name: refused, platform key unread, no model call, no credit$kind",
    async (action) => {
      const { result, reads } = await watchingPlatformKeys(action.call);
      expect({
        status: result.status,
        platformKeyReads: reads,
        modelCalls: h.state.modelCalls.map((c) => c.model),
        creditsRemaining: owner().creditsRemaining,
        totalCreditsUsed: owner().totalCreditsUsed,
        reports: h.state.reports.size,
        existingReportBody: h.state.reports.get("report-1").detailedReport ?? null,
      }).toEqual({
        status: 402,
        platformKeyReads: [],
        modelCalls: [],
        creditsRemaining: 5,
        totalCreditsUsed: 0,
        reports: 1,
        existingReportBody: null,
      });
    },
  );

  it.each(ACTIONS.filter((a) => foundingGrant || !a.paidDepth))(
    "$name: the refusal says to add an Anthropic key and where",
    async (action) => {
      const response = await action.call();
      const text = JSON.stringify(await response.json());
      expect(text).toMatch(/anthropic/i);
      expect(text).toContain("AI Providers");
    },
  );

  it("the credit check reports no AI credential", async () => {
    const { result, reads } = await watchingPlatformKeys(() =>
      checkCredits(new NextRequest("http://localhost/api/reports/check-credits")),
    );
    expect({ ...(await result.json()), reads }).toMatchObject({
      canCreate: true,
      hasApiKey: false,
      reads: [],
    });
  });
});

describe("unchanged control: an ordinary trial on a paid-plan report depth", () => {
  it.each(ACTIONS.filter((a) => a.paidDepth))(
    "$name is stopped earlier, by the paid-plan gate",
    async (action) => {
      const response = await action.call();
      expect(response.status).toBe(402);
      expect(JSON.stringify(await response.json())).toContain(
        PAID_BASE_PLAN_MESSAGE,
      );
    },
  );
});

describe("a trial with its own Anthropic key", () => {
  // Own-key runs pin the credit behaviour of the base commit. The optimised
  // report is the exception: there it also made a call without that key.
  it.each(
    ACTIONS.map((a) => ({
      ...a,
      kind:
        a.name === "optimised inspection report"
          ? ""
          : " [unchanged control]",
    })),
  )(
    "$name runs on that key only and charges as before$kind",
    async (action) => {
      h.state.foundingGrant = true;
      h.state.ownKey = OWN;
      const { result, reads } = await watchingPlatformKeys(action.call);
      expect(result.status).toBe(action.ok);
      expect(reads).toEqual([]);
      expect(h.state.modelCalls.length).toBeGreaterThan(0);
      expect([...new Set(h.state.modelCalls.map((c) => c.apiKey))]).toEqual([OWN]);
      expect(owner().creditsRemaining).toBe(action.ownKeyCredits);
    },
  );
});
