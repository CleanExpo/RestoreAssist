/**
 * RA-8908: the platform AI key is default deny.
 *
 * The audience below is the most permissive one there is: an in-date trial with
 * credits, no key of its own, and a platform key configured. Everything that is
 * not an explicitly listed report action must still be refused.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const PLATFORM = "sk-ant-fake-placeholder-not-a-key";

const getEffectiveSubscription = vi.fn();
const listConfiguredAiConnections = vi.fn();
const getProviderApiKey = vi.fn();
const getProviderCredentials = vi.fn();
const reserveTrialReportCredit = vi.fn();
const returnTrialReportCredit = vi.fn();
const applyRateLimit = vi.fn();
const anthropicConstructed = vi.fn();

vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    constructor(options: unknown) {
      anthropicConstructed(options);
    }
  },
}));
vi.mock("@/lib/organization-credits", () => ({
  getOrganizationOwner: vi.fn(async (userId: string) => userId),
  getEffectiveSubscription: (...a: unknown[]) => getEffectiveSubscription(...a),
}));
vi.mock("@/lib/services/integrations/ai-connections", () => ({
  listConfiguredAiConnections: (...a: unknown[]) =>
    listConfiguredAiConnections(...a),
}));
vi.mock("@/lib/workspace/provider-connections", () => ({
  getWorkspaceForUser: vi.fn(async () => null),
  getProviderApiKey: (...a: unknown[]) => getProviderApiKey(...a),
  getProviderCredentials: (...a: unknown[]) => getProviderCredentials(...a),
  hasActiveOperatingProviderConnection: vi.fn(async () => false),
  META_API_BASE_URL: "http://localhost/unused",
  META_DEFAULT_CHAT_MODEL: "unused",
}));
vi.mock("@/lib/report-limits", () => ({
  reserveTrialReportCredit: (...a: unknown[]) => reserveTrialReportCredit(...a),
  returnTrialReportCredit: (...a: unknown[]) => returnTrialReportCredit(...a),
}));
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: (...a: unknown[]) => applyRateLimit(...a),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: vi.fn(async () => ({
        role: "ADMIN",
        organizationId: null,
        managedById: null,
      })),
    },
    integration: { findMany: vi.fn(async () => []) },
  },
}));

import {
  NoWorkspaceKeyError,
  resolveWorkspaceAiKey,
} from "@/lib/ai/resolve-workspace-ai-key";
import { takeReportAiKey } from "@/lib/ai/report-ai-key";
import {
  PLATFORM_KEY_SURFACES,
  ReportAiGrantRefusedError,
  type PlatformKeySurface,
} from "@/lib/ai/platform-trial-credential";
import {
  PlatformKeyRefusedError,
  resolveAgentAiKey,
} from "@/lib/agents/ai-bridge";
import { getAnthropicApiKey } from "@/lib/ai-provider";
import { callAnthropic } from "@/lib/services/ai/anthropic-gateway";

const request = () => new NextRequest("http://localhost/api/x", { method: "POST" });

const FUNDED_TRIAL = {
  id: "owner-1",
  subscriptionStatus: "TRIAL",
  creditsRemaining: 5,
  trialEndsAt: new Date("2099-01-01"),
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("ANTHROPIC_API_KEY", PLATFORM);
  getEffectiveSubscription.mockResolvedValue(FUNDED_TRIAL);
  listConfiguredAiConnections.mockResolvedValue({
    workspaceId: "ws-1",
    connections: [],
  });
  reserveTrialReportCredit.mockResolvedValue({
    adminId: "owner-1",
    usageAccounts: [],
  });
  returnTrialReportCredit.mockResolvedValue("returned");
  applyRateLimit.mockResolvedValue(null);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("a caller that is not on the list", () => {
  it("gets no key from the resolver, even for a funded trial", async () => {
    await expect(
      resolveWorkspaceAiKey("owner-1", "ANTHROPIC"),
    ).rejects.toMatchObject({
      name: "NoWorkspaceKeyError",
      reason: "BYOK_REQUIRED",
    });
  });

  it("gets no key from the agent bridge", async () => {
    await expect(
      resolveAgentAiKey("owner-1", "byok-only"),
    ).rejects.toBeInstanceOf(PlatformKeyRefusedError);
  });

  it.each(["something-new", "toString", "__proto__", "constructor", ""])(
    "is refused the grant for the unlisted surface %j and no credit moves",
    async (surface) => {
      await expect(
        takeReportAiKey(request(), "owner-1", surface as PlatformKeySurface),
      ).rejects.toBeInstanceOf(NoWorkspaceKeyError);
      expect(reserveTrialReportCredit).not.toHaveBeenCalled();
    },
  );

  it("cannot widen the list at runtime", () => {
    expect(Object.isFrozen(PLATFORM_KEY_SURFACES)).toBe(true);
    expect(Object.keys(PLATFORM_KEY_SURFACES).sort()).toEqual([
      "inspection-report-optimised",
      "report-client-summary",
      "report-create",
      "report-generate-enhanced",
    ]);
  });
});

describe("a listed report surface", () => {
  it("receives the platform key only after the credit is taken", async () => {
    const order: string[] = [];
    reserveTrialReportCredit.mockImplementation(async () => {
      order.push("reserved");
    });
    const key = await takeReportAiKey(request(), "owner-1", "report-create");
    order.push("key");
    expect(order).toEqual(["reserved", "key"]);
    expect(key).toMatchObject({ apiKey: PLATFORM, charged: true });
  });

  it("returns the credit once however often refund is called", async () => {
    const key = await takeReportAiKey(request(), "owner-1", "report-create");
    await key.refund();
    await key.refund();
    expect(returnTrialReportCredit).toHaveBeenCalledTimes(1);
    expect(returnTrialReportCredit).toHaveBeenCalledWith({
      adminId: "owner-1",
      usageAccounts: [],
    });
  });

  it("uses the business's own key first and takes no credit", async () => {
    listConfiguredAiConnections.mockResolvedValue({
      workspaceId: "ws-1",
      connections: [{ id: "c1", provider: "ANTHROPIC", status: "ACTIVE" }],
    });
    getProviderApiKey.mockResolvedValue("sk-ant-fake-own-placeholder");
    const key = await takeReportAiKey(request(), "owner-1", "report-create");
    expect(key).toMatchObject({ source: "byok", charged: false });
    await key.refund();
    expect(reserveTrialReportCredit).not.toHaveBeenCalled();
    expect(returnTrialReportCredit).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a disabled own connection",
      () =>
        listConfiguredAiConnections.mockResolvedValue({
          workspaceId: "ws-1",
          connections: [{ id: "c1", provider: "ANTHROPIC", status: "DISABLED" }],
        }),
    ],
    [
      "a paid account",
      () =>
        getEffectiveSubscription.mockResolvedValue({
          ...FUNDED_TRIAL,
          subscriptionStatus: "ACTIVE",
        }),
    ],
    [
      "a trial with no credits",
      () =>
        getEffectiveSubscription.mockResolvedValue({
          ...FUNDED_TRIAL,
          creditsRemaining: 0,
        }),
    ],
    [
      "an expired trial",
      () =>
        getEffectiveSubscription.mockResolvedValue({
          ...FUNDED_TRIAL,
          trialEndsAt: new Date("2000-01-01"),
        }),
    ],
  ])("refuses %s without moving a credit", async (_label, arrange) => {
    arrange();
    await expect(
      takeReportAiKey(request(), "owner-1", "report-create"),
    ).rejects.toBeInstanceOf(NoWorkspaceKeyError);
    expect(reserveTrialReportCredit).not.toHaveBeenCalled();
  });

  it("passes on a failed key lookup without taking a credit", async () => {
    // Once only: a swallowed failure would let the grant read succeed.
    listConfiguredAiConnections.mockRejectedValueOnce(new Error("lookup failed"));
    await expect(
      takeReportAiKey(request(), "owner-1", "report-create"),
    ).rejects.toThrow("lookup failed");
    expect(reserveTrialReportCredit).not.toHaveBeenCalled();
  });

  it("says the platform is not ready when a funded trial has no platform key", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    await expect(
      takeReportAiKey(request(), "owner-1", "report-create"),
    ).rejects.toMatchObject({ reason: "PLATFORM_NOT_READY" });
    expect(reserveTrialReportCredit).not.toHaveBeenCalled();
  });

  it("gives no key when the credit cannot be taken", async () => {
    reserveTrialReportCredit.mockRejectedValue(new Error("INSUFFICIENT_CREDITS"));
    await expect(
      takeReportAiKey(request(), "owner-1", "report-create"),
    ).rejects.toMatchObject({
      name: "ReportAiGrantRefusedError",
      reason: "NO_CREDITS",
    });
  });

  it("gives no key past the daily limit, which fails closed", async () => {
    applyRateLimit.mockResolvedValue(
      NextResponse.json({ error: "Too many requests" }, { status: 429 }),
    );
    await expect(
      takeReportAiKey(request(), "owner-1", "report-create"),
    ).rejects.toBeInstanceOf(ReportAiGrantRefusedError);
    expect(reserveTrialReportCredit).not.toHaveBeenCalled();
    expect(applyRateLimit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        key: "owner-1",
        failClosedOnUpstashError: true,
      }),
    );
  });
});

describe("the older routes to the environment key", () => {
  it("getAnthropicApiKey has no environment fallback", async () => {
    await expect(getAnthropicApiKey("owner-1")).rejects.toThrow(
      /No Anthropic API key/,
    );
  });

  it("the gateway given an empty key string builds no client", async () => {
    const result = await callAnthropic({
      userId: "owner-1",
      apiKey: "",
      request: { model: "m", max_tokens: 1, messages: [] },
    });
    expect(result).toMatchObject({ ok: false, reason: "KEY_MISSING" });
    expect(anthropicConstructed).not.toHaveBeenCalled();
  });
});
