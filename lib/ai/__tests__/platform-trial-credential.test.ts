import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getEffectiveSubscription = vi.fn();
const hasActiveOperatingProviderConnection = vi.fn();
const getOrganizationOwner = vi.fn();
const listConfiguredAiConnections = vi.fn();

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
  describeFundedTrial,
  hasReportGenerationCredential,
  isFundedTrialAccount,
  isPlatformTrialKey,
  platformStaffEmbeddingKey,
} from "../platform-trial-credential";

const future = new Date("2026-12-01T00:00:00.000Z");
const past = new Date("2026-01-01T00:00:00.000Z");
const now = new Date("2026-09-13T00:00:00.000Z");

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

  it("fails for ACTIVE, zero-credit and expired accounts", () => {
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
  it("treats a missing trialEndsAt as still in-date (matches getTrialStatus)", () => {
    expect(
      isFundedTrialAccount({
        subscriptionStatus: "TRIAL",
        creditsRemaining: 1,
        trialEndsAt: null,
        now,
      }),
    ).toBe(true);
  });

  it("fails for CANCELED, PAST_DUE and INACTIVE", () => {
    for (const subscriptionStatus of ["CANCELED", "PAST_DUE", "INACTIVE"]) {
      expect(
        isFundedTrialAccount({
          subscriptionStatus,
          creditsRemaining: 50,
          trialEndsAt: future,
          now,
        }),
      ).toBe(false);
    }
  });
});

describe("describeFundedTrial / hasReportGenerationCredential (RA-8908)", () => {
  const trial = { subscriptionStatus: "TRIAL", creditsRemaining: 50, trialEndsAt: future };

  beforeEach(() => {
    // The functions below read the real clock. Freeze it, so `future` stays in the
    // future whatever day this runs (RA-8778). Only Date is faked: the awaits stay real.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    getEffectiveSubscription.mockReset().mockResolvedValue(trial);
    hasActiveOperatingProviderConnection.mockReset().mockResolvedValue(false);
    getOrganizationOwner.mockReset().mockImplementation(async (userId: string) => userId);
    listConfiguredAiConnections.mockReset().mockResolvedValue({ workspaceId: "fixture-workspace", connections: [] });
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-platform-test");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("a funded trial without its own key has no report credential, platform key or not", async () => {
    expect(await describeFundedTrial("trial-user")).toEqual({ fundedTrial: true });
    expect(await hasReportGenerationCredential("trial-user")).toBe(false);
  });

  it.each(["DISABLED", "FAILED"])("reports a configured Anthropic %s connection without changing funded eligibility", async (status) => {
    listConfiguredAiConnections.mockResolvedValue({ workspaceId: "fixture-workspace", connections: [{ provider: "ANTHROPIC", status }] });
    expect(await describeFundedTrial("trial-user")).toEqual({ fundedTrial: true, anthropicStatus: status });
    expect(await hasReportGenerationCredential("trial-user")).toBe(false);
  });

  it("does not report another provider's connection as the Anthropic one", async () => {
    listConfiguredAiConnections.mockResolvedValue({ workspaceId: "fixture-workspace", connections: [{ provider: "OPENAI", status: "DISABLED" }] });
    expect(await describeFundedTrial("trial-user")).toEqual({ fundedTrial: true });
  });

  it("an operating connection of its own is the only report credential", async () => {
    hasActiveOperatingProviderConnection.mockResolvedValue(true);
    expect(await hasReportGenerationCredential("trial-user")).toBe(true);
  });

  it("reads the organisation owner for a team member", async () => {
    getOrganizationOwner.mockResolvedValue("organisation-owner");
    await describeFundedTrial("team-member");
    await hasReportGenerationCredential("team-member");
    expect(getEffectiveSubscription).toHaveBeenCalledWith("organisation-owner");
    expect(listConfiguredAiConnections).toHaveBeenCalledWith("organisation-owner");
    expect(hasActiveOperatingProviderConnection).toHaveBeenCalledWith("organisation-owner");
  });

  it("surfaces a metadata failure", async () => {
    listConfiguredAiConnections.mockRejectedValue(new Error("synthetic metadata failure"));
    await expect(describeFundedTrial("trial-user")).rejects.toThrow("synthetic metadata failure");
  });

  it("a paid account without credits is not a funded trial", async () => {
    getEffectiveSubscription.mockResolvedValue({ subscriptionStatus: "ACTIVE", creditsRemaining: 0, trialEndsAt: null });
    expect(await describeFundedTrial("paid-user")).toEqual({ fundedTrial: false });
    expect(await hasReportGenerationCredential("paid-user")).toBe(false);
  });
});

describe("the platform's own keys", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("recognises the platform Anthropic key and nothing else", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-platform-test");
    expect(isPlatformTrialKey("sk-ant-platform-test")).toBe(true);
    expect(isPlatformTrialKey("sk-ant-own-test")).toBe(false);
  });

  it("a blank or non-Anthropic env value is not a platform Anthropic key", () => {
    for (const value of ["", "   ", "sk-openai-not-anthropic"]) {
      vi.stubEnv("ANTHROPIC_API_KEY", value);
      expect(isPlatformTrialKey(value.trim())).toBe(false);
    }
  });

  it("gives staff tools the platform embedding key, or null when blank", () => {
    vi.stubEnv("OPENAI_API_KEY", " platform-embedding-test ");
    expect(platformStaffEmbeddingKey()).toBe("platform-embedding-test");
    vi.stubEnv("OPENAI_API_KEY", "  ");
    expect(platformStaffEmbeddingKey()).toBeNull();
  });
});
