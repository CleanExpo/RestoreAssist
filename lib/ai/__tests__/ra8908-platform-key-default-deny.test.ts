/**
 * RA-8908: no customer caller is given a platform AI key.
 *
 * The audience below is the most favoured one there was: an in-date trial with
 * credits, no key of its own, and platform keys configured. It is refused.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const PLATFORM = "sk-ant-fake-placeholder-not-a-key";

const getEffectiveSubscription = vi.fn();
const listConfiguredAiConnections = vi.fn();
const getProviderApiKey = vi.fn();
const getProviderCredentials = vi.fn();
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
import { resolveOwnEmbeddingKey } from "@/lib/ai/own-embedding-key";
import * as platformTrialCredential from "@/lib/ai/platform-trial-credential";
import {
  PlatformKeyRefusedError,
  resolveAgentAiKey,
} from "@/lib/agents/ai-bridge";
import { getAnthropicApiKey } from "@/lib/ai-provider";
import { callAnthropic } from "@/lib/services/ai/anthropic-gateway";

const FUNDED_TRIAL = {
  id: "owner-1",
  subscriptionStatus: "TRIAL",
  creditsRemaining: 5,
  trialEndsAt: new Date("2099-01-01"),
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("ANTHROPIC_API_KEY", PLATFORM);
  vi.stubEnv("OPENAI_API_KEY", "platform-embedding-placeholder");
  getEffectiveSubscription.mockResolvedValue(FUNDED_TRIAL);
  listConfiguredAiConnections.mockResolvedValue({
    workspaceId: "ws-1",
    connections: [],
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("a funded trial with no key of its own", () => {
  it("gets no key from the resolver", async () => {
    await expect(
      resolveWorkspaceAiKey("owner-1", "ANTHROPIC"),
    ).rejects.toMatchObject({
      name: "NoWorkspaceKeyError",
      provider: "ANTHROPIC",
    });
  });

  it("gets no key from the agent bridge", async () => {
    await expect(
      resolveAgentAiKey("owner-1", "byok-only"),
    ).rejects.toBeInstanceOf(PlatformKeyRefusedError);
  });

  it("gets no embedding key", async () => {
    await expect(resolveOwnEmbeddingKey("owner-1")).resolves.toBeNull();
  });

  it("has nothing in the trial module that hands out a platform Anthropic key", () => {
    expect(Object.keys(platformTrialCredential).sort()).toEqual([
      "describeFundedTrial",
      "hasReportGenerationCredential",
      "isFundedTrialAccount",
      "isPlatformTrialKey",
      "platformStaffEmbeddingKey",
    ]);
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
  ])("is refused the same way as %s", async (_label, arrange) => {
    arrange();
    await expect(
      resolveWorkspaceAiKey("owner-1", "ANTHROPIC"),
    ).rejects.toBeInstanceOf(NoWorkspaceKeyError);
  });

  it("passes on a failed key lookup", async () => {
    listConfiguredAiConnections.mockRejectedValueOnce(new Error("lookup failed"));
    await expect(
      resolveWorkspaceAiKey("owner-1", "ANTHROPIC"),
    ).rejects.toThrow("lookup failed");
  });

  it("is given its own key once it has one", async () => {
    listConfiguredAiConnections.mockResolvedValue({
      workspaceId: "ws-1",
      connections: [{ id: "c1", provider: "ANTHROPIC", status: "ACTIVE" }],
    });
    getProviderApiKey.mockResolvedValue("sk-ant-fake-own-placeholder");
    await expect(resolveWorkspaceAiKey("owner-1", "ANTHROPIC")).resolves.toMatchObject({
      apiKey: "sk-ant-fake-own-placeholder",
      source: "byok",
    });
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
