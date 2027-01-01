import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { OPTIMISED_AI_KEY_REQUIRED_BODY } from "@/lib/signup-pricing-honesty";

const getServerSession = vi.fn();
const applyRateLimit = vi.fn();
const userFindUnique = vi.fn();
const reportFindUnique = vi.fn();
const featureEntitlementFindFirst = vi.fn();
const resolveReportProvider = vi.fn();
const getLatestAIIntegration = vi.fn();
const resolveWorkspaceAiKey = vi.fn();

vi.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => getServerSession(...args),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: (...args: unknown[]) => applyRateLimit(...args),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: (...args: unknown[]) => userFindUnique(...args) },
    report: {
      findUnique: (...args: unknown[]) => reportFindUnique(...args),
    },
    // No Founding Trial grant event: only the complimentary row decides here.
    subscriptionEvent: { findFirst: async () => null },
    featureEntitlement: {
      findFirst: (...args: unknown[]) => featureEntitlementFindFirst(...args),
    },
  },
}));
vi.mock("../provider", () => ({
  resolveReportProvider: (...args: unknown[]) => resolveReportProvider(...args),
}));
vi.mock("@/lib/ai-provider", () => ({
  getLatestAIIntegration: (...args: unknown[]) =>
    getLatestAIIntegration(...args),
  callAIProvider: vi.fn(),
}));
vi.mock("@/lib/ai/resolve-workspace-ai-key", async () => {
  const actual = await vi.importActual<
    typeof import("@/lib/ai/resolve-workspace-ai-key")
  >("@/lib/ai/resolve-workspace-ai-key");
  return {
    ...actual,
    resolveWorkspaceAiKey: (...args: unknown[]) =>
      resolveWorkspaceAiKey(...args),
  };
});

import { POST } from "../route";
import { NoWorkspaceKeyError } from "@/lib/ai/resolve-workspace-ai-key";
import { PAID_BASE_PLAN_MESSAGE } from "@/lib/billing/paid-base-plan-copy";

function makeRequest(body: Record<string, unknown>) {
  return new NextRequest(
    "http://localhost/api/reports/generate-inspection-report",
    {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json" },
    },
  );
}

function sessionUser(subscriptionStatus: "TRIAL" | "ACTIVE") {
  return {
    id: "user-1",
    name: "Taylor",
    email: "taylor@example.com",
    businessName: null,
    businessAddress: null,
    businessLogo: null,
    businessABN: null,
    businessPhone: null,
    businessEmail: null,
    subscriptionStatus,
    trialEndsAt: new Date("2099-01-01"),
    pricingConfig: null,
  };
}

function minimalReport() {
  return {
    id: "report-1",
    userId: "user-1",
    technicianReportAnalysis: null,
    tier1Responses: null,
    tier2Responses: null,
    tier3Responses: null,
    psychrometricAssessment: null,
    scopeAreas: null,
    equipmentSelection: null,
    propertyPostcode: "4000",
    reportDepthLevel: "Enhanced",
    client: { company: "Acme", name: "Pat" },
    inspection: { propertyCountry: "AU" },
    authorityForms: [],
  };
}

beforeEach(() => {
  getServerSession.mockReset();
  applyRateLimit.mockReset();
  userFindUnique.mockReset();
  reportFindUnique.mockReset();
  featureEntitlementFindFirst.mockReset();
  featureEntitlementFindFirst.mockResolvedValue(null);
  resolveReportProvider.mockReset();
  getLatestAIIntegration.mockReset();
  resolveWorkspaceAiKey.mockReset();

  getServerSession.mockResolvedValue({ user: { id: "user-1" } });
  applyRateLimit.mockResolvedValue(null);
  userFindUnique.mockResolvedValue(sessionUser("TRIAL"));
  reportFindUnique.mockResolvedValue(minimalReport());
  resolveReportProvider.mockResolvedValue(null);
  getLatestAIIntegration.mockResolvedValue(null);
});

describe("POST /api/reports/generate-inspection-report — RA-7601 400 copy", () => {
  const OPTIMISED = { reportId: "report-1", reportType: "optimised" };
  // Basic spends no AI key (RA-8908), so the key copy is reached by Optimised,
  // which a trial passes only with the Founding Trial grant.
  beforeEach(() => {
    featureEntitlementFindFirst.mockResolvedValue({ id: "founding-grant" });
  });

  it.each(["ACTIVE", "TRIAL"] as const)(
    "%s account: an unreadable key is a 400 that asks for its own key and leaks nothing",
    async (status) => {
      userFindUnique.mockResolvedValue(sessionUser(status));
      resolveWorkspaceAiKey.mockRejectedValueOnce(
        new Error("decrypt failed — do not leak"),
      );

      const res = await POST(makeRequest(OPTIMISED));
      const body = await res.json();

      expect(res.status).toBe(400);
      expect(body.error.code).toBe("VALIDATION");
      expect(body.error.message).toBe(OPTIMISED_AI_KEY_REQUIRED_BODY);
      expect(body.error.message).not.toMatch(/decrypt failed/i);
    },
  );

  it("NoWorkspaceKeyError is a 402 that names the keys and where to add one", async () => {
    resolveWorkspaceAiKey.mockRejectedValueOnce(
      new NoWorkspaceKeyError("ANTHROPIC"),
    );

    const res = await POST(makeRequest(OPTIMISED));
    const body = await res.json();

    expect(res.status).toBe(402);
    expect(body.error.code).toBe("PAYMENT_REQUIRED");
    expect(body.error.message).toBe(OPTIMISED_AI_KEY_REQUIRED_BODY);
    expect(body.error.message).toContain("Settings → AI Providers");
  });

  it("explicit enhanced on trial is the paid-plan 402, before any key is looked up", async () => {
    featureEntitlementFindFirst.mockResolvedValue(null);

    const res = await POST(
      makeRequest({ reportId: "report-1", reportType: "enhanced" }),
    );
    const body = await res.json();

    expect(res.status).toBe(402);
    expect(body.error.code).toBe("PAYMENT_REQUIRED");
    expect(body.error.message).toBe(PAID_BASE_PLAN_MESSAGE);
    expect(resolveWorkspaceAiKey).not.toHaveBeenCalled();
  });
});
