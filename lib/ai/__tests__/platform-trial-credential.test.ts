import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getEffectiveSubscription = vi.fn();
const hasActiveOperatingProviderConnection = vi.fn();
const getOrganizationOwner = vi.fn();
const listConfiguredAiConnections = vi.fn();
const reserveTrialReportCredit = vi.fn();

vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: async () => null }));
vi.mock("@/lib/report-limits", () => ({
  reserveTrialReportCredit: (...args: unknown[]) =>
    reserveTrialReportCredit(...args),
  refundCreditsAndTrackUsage: async () => ({ refunded: true }),
}));

vi.mock("@/lib/organization-credits", () => ({
  getOrganizationOwner: (...args: unknown[]) => getOrganizationOwner(...args),
  getEffectiveSubscription: (...args: unknown[]) =>
    getEffectiveSubscription(...args),
}));

vi.mock("@/lib/services/integrations/ai-connections", () => ({
  listConfiguredAiConnections: (...args: unknown[]) => listConfiguredAiConnections(...args),
}));

vi.mock("@/lib/workspace/provider-connections", () => ({
  hasActiveOperatingProviderConnection: (...args: unknown[]) =>
    hasActiveOperatingProviderConnection(...args),
}));

import {
  canUsePlatformTrialCredential,
  describePlatformTrialCoverage,
  hasReportGenerationCredential,
  isFundedTrialAccount,
  isPlatformTrialEligible,
  takePlatformReportGrant,
  type PlatformKeySurface,
} from "../platform-trial-credential";

const future = new Date("2026-12-01T00:00:00.000Z");
const past = new Date("2026-01-01T00:00:00.000Z");
const now = new Date("2026-09-13T00:00:00.000Z");

// RA-8908: the report grant is the only way to the platform key.
const grantKey = async (
  userId: string,
  surface: PlatformKeySurface = "report-create",
) =>
  (
    await takePlatformReportGrant(
      new NextRequest("http://localhost/api/reports"),
      userId,
      surface,
    )
  )?.apiKey ?? null;

describe("isFundedTrialAccount (RA-7569)", () => {
  it("passes for an in-date TRIAL with remaining credits, even with no platform key", () => {
    expect(
      isFundedTrialAccount({
        subscriptionStatus: "TRIAL",
        creditsRemaining: 50,
        trialEndsAt: future,
        now,
      }),
    ).toBe(true);
  });

  it("fails for ACTIVE / expired / zero-credit the same way eligibility does", () => {
    expect(
      isFundedTrialAccount({
        subscriptionStatus: "ACTIVE",
        creditsRemaining: 50,
        trialEndsAt: future,
        now,
      }),
    ).toBe(false);
    expect(
      isFundedTrialAccount({
        subscriptionStatus: "TRIAL",
        creditsRemaining: 0,
        trialEndsAt: future,
        now,
      }),
    ).toBe(false);
    expect(
      isFundedTrialAccount({
        subscriptionStatus: "TRIAL",
        creditsRemaining: 50,
        trialEndsAt: past,
        now,
      }),
    ).toBe(false);
  });
});

describe("isPlatformTrialEligible (RA-6801)", () => {
  it("passes for an in-date TRIAL with remaining credits and a platform key", () => {
    expect(
      isPlatformTrialEligible({
        subscriptionStatus: "TRIAL",
        creditsRemaining: 50,
        trialEndsAt: future,
        platformKeyPresent: true,
        now,
      }),
    ).toBe(true);
  });

  it("fails when the platform key is missing — cannot silently invent a credential", () => {
    expect(
      isPlatformTrialEligible({
        subscriptionStatus: "TRIAL",
        creditsRemaining: 50,
        trialEndsAt: future,
        platformKeyPresent: false,
        now,
      }),
    ).toBe(false);
  });

  it("fails for ACTIVE even when leftover credits and a platform key exist", () => {
    expect(
      isPlatformTrialEligible({
        subscriptionStatus: "ACTIVE",
        creditsRemaining: 12,
        trialEndsAt: future,
        platformKeyPresent: true,
        now,
      }),
    ).toBe(false);
  });

  it("fails for CANCELED / PAST_DUE — those must not burn the platform key", () => {
    for (const subscriptionStatus of ["CANCELED", "PAST_DUE", "INACTIVE"]) {
      expect(
        isPlatformTrialEligible({
          subscriptionStatus,
          creditsRemaining: 50,
          trialEndsAt: future,
          platformKeyPresent: true,
          now,
        }),
      ).toBe(false);
    }
  });

  it("fails when trial credits are exhausted", () => {
    expect(
      isPlatformTrialEligible({
        subscriptionStatus: "TRIAL",
        creditsRemaining: 0,
        trialEndsAt: future,
        platformKeyPresent: true,
        now,
      }),
    ).toBe(false);
  });

  it("fails when the trial has expired", () => {
    expect(
      isPlatformTrialEligible({
        subscriptionStatus: "TRIAL",
        creditsRemaining: 50,
        trialEndsAt: past,
        platformKeyPresent: true,
        now,
      }),
    ).toBe(false);
  });

  it("treats a missing trialEndsAt as still in-date (matches getTrialStatus)", () => {
    expect(
      isPlatformTrialEligible({
        subscriptionStatus: "TRIAL",
        creditsRemaining: 1,
        trialEndsAt: null,
        platformKeyPresent: true,
        now,
      }),
    ).toBe(true);
  });
});

describe("canUsePlatformTrialCredential / hasReportGenerationCredential", () => {
  const originalKey = process.env.ANTHROPIC_API_KEY;

  beforeEach(() => {
    // The functions below read the real clock. Freeze it, so `future` stays in the
    // future whatever day this runs (RA-8778). Only Date is faked: the awaits stay real.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    getEffectiveSubscription.mockReset();
    reserveTrialReportCredit.mockReset();
    hasActiveOperatingProviderConnection.mockReset();
    getOrganizationOwner.mockReset().mockImplementation(async (userId: string) => userId);
    listConfiguredAiConnections.mockReset().mockResolvedValue({ workspaceId: "fixture-workspace", connections: [] });
    process.env.ANTHROPIC_API_KEY = "sk-ant-platform-test";
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = originalKey;
  });

  it("trial without BYOK and with credits may use the platform credential", async () => {
    getEffectiveSubscription.mockResolvedValue({
      subscriptionStatus: "TRIAL",
      creditsRemaining: 50,
      trialEndsAt: future,
    });
    hasActiveOperatingProviderConnection.mockResolvedValue(false);

    expect(await canUsePlatformTrialCredential("trial-user")).toBe(true);
    expect(await hasReportGenerationCredential("trial-user")).toBe(true);
    expect(await grantKey("trial-user")).toBe("sk-ant-platform-test");
    expect(reserveTrialReportCredit).toHaveBeenCalledTimes(1);
  });

  it.each(["DISABLED", "FAILED"])("configured Anthropic %s blocks advertised trial availability without changing funded eligibility", async (status) => {
    getEffectiveSubscription.mockResolvedValue({ subscriptionStatus: "TRIAL", creditsRemaining: 50, trialEndsAt: future });
    hasActiveOperatingProviderConnection.mockResolvedValue(false);
    listConfiguredAiConnections.mockResolvedValue({ workspaceId: "fixture-workspace", connections: [{ provider: "ANTHROPIC", status }] });
    const coverage = await describePlatformTrialCoverage("trial-user");
    expect(coverage).toMatchObject({ fundedTrial: true, platformKeyPresent: true, canUsePlatformTrial: false, platformProviderStatus: status });
    expect(await hasReportGenerationCredential("trial-user")).toBe(false);
    expect(await grantKey("trial-user")).toBeNull();
  });

  it("configured ACTIVE Anthropic uses BYOK availability without advertising platform fallback", async () => {
    getEffectiveSubscription.mockResolvedValue({ subscriptionStatus: "TRIAL", creditsRemaining: 50, trialEndsAt: future });
    hasActiveOperatingProviderConnection.mockResolvedValue(true);
    listConfiguredAiConnections.mockResolvedValue({ workspaceId: "fixture-workspace", connections: [{ provider: "ANTHROPIC", status: "ACTIVE" }] });
    expect(await canUsePlatformTrialCredential("trial-user")).toBe(false);
    expect(await hasReportGenerationCredential("trial-user")).toBe(true);
  });

  it("a disabled different provider does not block intended Anthropic trial availability", async () => {
    getEffectiveSubscription.mockResolvedValue({ subscriptionStatus: "TRIAL", creditsRemaining: 50, trialEndsAt: future });
    listConfiguredAiConnections.mockResolvedValue({ workspaceId: "fixture-workspace", connections: [{ provider: "OPENAI", status: "DISABLED" }] });
    expect(await canUsePlatformTrialCredential("trial-user")).toBe(true);
  });

  it("readiness and platform metadata resolve the same organisation owner", async () => {
    getOrganizationOwner.mockResolvedValue("organisation-owner");
    hasActiveOperatingProviderConnection.mockResolvedValue(false);
    getEffectiveSubscription.mockResolvedValue({ subscriptionStatus: "TRIAL", creditsRemaining: 50, trialEndsAt: future });
    expect(await hasReportGenerationCredential("team-member")).toBe(true);
    expect(hasActiveOperatingProviderConnection).toHaveBeenCalledWith("organisation-owner");
    expect(listConfiguredAiConnections).toHaveBeenCalledWith("organisation-owner");
    expect(getEffectiveSubscription).toHaveBeenCalledWith("organisation-owner");
  });

  it("a metadata failure cannot advertise platform availability", async () => {
    getEffectiveSubscription.mockResolvedValue({ subscriptionStatus: "TRIAL", creditsRemaining: 50, trialEndsAt: future });
    listConfiguredAiConnections.mockRejectedValue(new Error("synthetic metadata failure"));
    await expect(canUsePlatformTrialCredential("trial-user")).rejects.toThrow("synthetic metadata failure");
  });

  it("hands nothing to an action that is not on the list", async () => {
    getEffectiveSubscription.mockResolvedValue({
      subscriptionStatus: "TRIAL",
      creditsRemaining: 50,
      trialEndsAt: future,
    });

    expect(
      await grantKey("trial-user", "chatbot" as PlatformKeySurface),
    ).toBeNull();
    expect(reserveTrialReportCredit).not.toHaveBeenCalled();
  });

  it("non-trial without BYOK cannot silently burn the platform key", async () => {
    getEffectiveSubscription.mockResolvedValue({
      subscriptionStatus: "ACTIVE",
      creditsRemaining: 0,
      trialEndsAt: null,
    });
    hasActiveOperatingProviderConnection.mockResolvedValue(false);

    expect(await canUsePlatformTrialCredential("paid-user")).toBe(false);
    expect(await hasReportGenerationCredential("paid-user")).toBe(false);
    expect(await grantKey("paid-user")).toBeNull();
  });

  it("BYOK still wins for a paid workspace", async () => {
    getEffectiveSubscription.mockResolvedValue({
      subscriptionStatus: "ACTIVE",
      creditsRemaining: 0,
      trialEndsAt: null,
    });
    hasActiveOperatingProviderConnection.mockResolvedValue(true);

    expect(await hasReportGenerationCredential("paid-byok")).toBe(true);
  });

  it("RA-7569: describePlatformTrialCoverage splits funded trial from a missing platform key", async () => {
    getEffectiveSubscription.mockResolvedValue({
      subscriptionStatus: "TRIAL",
      creditsRemaining: 50,
      trialEndsAt: future,
    });
    delete process.env.ANTHROPIC_API_KEY;

    const coverage = await describePlatformTrialCoverage("trial-user");
    expect(coverage.fundedTrial).toBe(true);
    expect(coverage.platformKeyPresent).toBe(false);
    expect(coverage.canUsePlatformTrial).toBe(false);
    expect(await canUsePlatformTrialCredential("trial-user")).toBe(false);
  });

  it("fail-closed: missing or blank ANTHROPIC_API_KEY is not a credential", async () => {
    getEffectiveSubscription.mockResolvedValue({
      subscriptionStatus: "TRIAL",
      creditsRemaining: 50,
      trialEndsAt: future,
    });
    hasActiveOperatingProviderConnection.mockResolvedValue(false);

    for (const value of [undefined, "", "   "]) {
      if (value === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = value;

      expect(await canUsePlatformTrialCredential("trial-user")).toBe(false);
      expect(await hasReportGenerationCredential("trial-user")).toBe(false);
      expect(await grantKey("trial-user")).toBeNull();
    }
  });

  it("fail-closed: a non-Anthropic env value does not green the trial path", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-openai-not-anthropic";
    getEffectiveSubscription.mockResolvedValue({
      subscriptionStatus: "TRIAL",
      creditsRemaining: 50,
      trialEndsAt: future,
    });
    hasActiveOperatingProviderConnection.mockResolvedValue(false);

    expect(await canUsePlatformTrialCredential("trial-user")).toBe(false);
    expect(await hasReportGenerationCredential("trial-user")).toBe(false);
    expect(await grantKey("trial-user")).toBeNull();
  });
});
