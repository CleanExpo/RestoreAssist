/**
 * RA-8908: setup for a new trial finishes with nothing red, and neither the
 * health checks nor the website lookup calls our hosted model.
 *
 * Runs without a database: the organisation is the one a new trial has after
 * filling in the required wizard steps.
 */
import { describe, expect, it, vi } from "vitest";

const { hosted, organisationUpdate, jobUpdate } = vi.hoisted(() => ({
  hosted: vi.fn(async () => {
    throw new Error("the hosted model must not be called");
  }),
  organisationUpdate: vi.fn(),
  jobUpdate: vi.fn(),
}));

vi.mock("@/lib/ai/gemma-client", () => ({ callGemma: hosted }));
vi.mock("@/lib/ai/model-router", () => ({ routeBasic: hosted }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    organization: {
      findUnique: async () => ({
        ownerId: "owner-1",
        name: "New Co",
        legalName: "New Co Pty Ltd",
        tradingName: null,
        country: "AU",
        abn: "53004085616",
        nzbn: null,
        state: "NSW",
        timezone: "Australia/Sydney",
        tradingStatus: "TRADING",
        address: null,
        logoUrl: null,
        primaryColor: null,
        owner: { integrations: [] },
      }),
      update: (...a: unknown[]) => organisationUpdate(...a),
    },
    organizationPricingConfig: {
      findUnique: async () => ({
        masterQualifiedNormalHours: 120,
        administrationFee: 250,
      }),
    },
    integration: { findMany: async () => [], findFirst: async () => null },
    hydrationJob: { update: (...a: unknown[]) => jobUpdate(...a) },
  },
}));
vi.mock("@/lib/services/integrations/select-oauth", () => ({
  selectOAuthIntegration: async () => ({ ok: false, reason: "NOT_FOUND" }),
}));
vi.mock("@/lib/generate-iicrc-report-pdf", () => ({
  generateIICRCReportPDF: async () => new Uint8Array(4096),
}));
vi.mock("@/lib/workspace/provider-connections", () => ({
  getWorkspaceForUser: async () => null,
  listProviderConnections: async () => [],
  validateProviderKey: async () => ({ valid: false }),
  OPERATING_PROVIDERS: ["ANTHROPIC", "OPENAI", "OPENROUTER", "META"],
}));
vi.mock("@/lib/ai/platform-trial-credential", () => ({
  describeFundedTrial: async () => ({ fundedTrial: true }),
}));
vi.mock("@/lib/branding/scrape", () => ({
  scrapeWebsite: async () => ({
    ok: true,
    data: {
      logoUrl: null,
      hero: "New Co restores water damaged buildings across New South Wales.",
    },
  }),
}));

import { runAllChecks } from "../checks";
import { runWebsiteJob } from "../jobs";

describe("a new trial in the setup wizard", () => {
  it("has no red check and makes no hosted model call", async () => {
    const results = await runAllChecks("org-1");
    expect(results.filter((r) => r.status === "red")).toEqual([]);
    const keys = results.find((r) => r.capability === "byok_keys");
    expect(keys?.status).toBe("yellow");
    expect(keys?.note).toMatch(/AI reports need your own AI key/);
    expect(results.map((r) => r.capability)).not.toContain("ai_generation");
    expect(hosted).not.toHaveBeenCalled();
  });

  it("reads the website without a hosted model call and keeps any about text", async () => {
    await runWebsiteJob("org-1", "https://example.com");
    expect(hosted).not.toHaveBeenCalled();
    expect(organisationUpdate).toHaveBeenCalledTimes(1);
    expect(organisationUpdate.mock.calls[0][0].data).not.toHaveProperty(
      "aboutCopy",
    );
    expect(jobUpdate.mock.calls.at(-1)![0].data.status).toBe("READY");
  });
});
