import { describe, it, expect, vi, beforeEach } from "vitest";
import { reportGenByokRequiredBody } from "@/lib/signup-pricing-honesty";

const getWorkspaceForUser = vi.fn();
const getProviderApiKey = vi.fn();
const listConfiguredAiConnections = vi.fn();

vi.mock("@/lib/organization-credits", () => ({
  getOrganizationOwner: vi.fn(async (userId: string) => userId),
}));
vi.mock("@/lib/services/integrations/ai-connections", () => ({
  listConfiguredAiConnections: (...args: unknown[]) => listConfiguredAiConnections(...args),
}));

vi.mock("../../workspace/provider-connections", () => ({
  getWorkspaceForUser: (...args: unknown[]) => getWorkspaceForUser(...args),
  getProviderApiKey: (...args: unknown[]) => getProviderApiKey(...args),
}));

import {
  resolveWorkspaceAiKey,
  NoWorkspaceKeyError,
} from "../resolve-workspace-ai-key";

beforeEach(() => {
  getWorkspaceForUser.mockReset();
  getProviderApiKey.mockReset();
  listConfiguredAiConnections.mockReset();
  listConfiguredAiConnections.mockImplementation(async (userId: string) => {
    const workspace = await getWorkspaceForUser(userId);
    return { workspaceId: workspace?.id ?? null, connections: [] };
  });
});

describe("resolveWorkspaceAiKey (RA-6921 P0)", () => {
  it("resolves the workspace's own BYOK key", async () => {
    getWorkspaceForUser.mockResolvedValue({ id: "ws_1", name: "Acme" });
    getProviderApiKey.mockResolvedValue("sk-client-owned");
    listConfiguredAiConnections.mockResolvedValue({
      workspaceId: "ws_1",
      connections: [{ id: "configured-openai", provider: "OPENAI", status: "ACTIVE" }],
    });

    const result = await resolveWorkspaceAiKey("user_1", "OPENAI");

    expect(result).toEqual({ workspaceId: "ws_1", apiKey: "sk-client-owned", source: "byok" });
    expect(getProviderApiKey).toHaveBeenCalledWith("ws_1", "OPENAI");
  });

  it("throws NoWorkspaceKeyError when the user has no workspace", async () => {
    getWorkspaceForUser.mockResolvedValue(null);

    await expect(resolveWorkspaceAiKey("user_1", "OPENAI")).rejects.toBeInstanceOf(
      NoWorkspaceKeyError,
    );
    expect(getProviderApiKey).not.toHaveBeenCalled();
  });

  it("throws NoWorkspaceKeyError when the workspace has no active key for the provider", async () => {
    getWorkspaceForUser.mockResolvedValue({ id: "ws_1", name: "Acme" });
    getProviderApiKey.mockResolvedValue(null);

    await expect(resolveWorkspaceAiKey("user_1", "ANTHROPIC")).rejects.toBeInstanceOf(
      NoWorkspaceKeyError,
    );
  });

  it("never falls back to a platform env var key on failure", async () => {
    getWorkspaceForUser.mockResolvedValue({ id: "ws_1", name: "Acme" });
    getProviderApiKey.mockResolvedValue(null);
    process.env.OPENAI_API_KEY = "sk-platform-should-never-be-used";

    await expect(resolveWorkspaceAiKey("user_1", "OPENAI")).rejects.toThrow(
      /No active OPENAI API key configured/,
    );

    delete process.env.OPENAI_API_KEY;
  });

  it("RA-8908: a funded trial without its own key is refused even with a platform env key", async () => {
    getWorkspaceForUser.mockResolvedValue({ id: "ws_1", name: "Trial Co" });
    getProviderApiKey.mockResolvedValue(null);
    process.env.ANTHROPIC_API_KEY = "sk-ant-must-not-leak";

    await expect(
      resolveWorkspaceAiKey("trial_user", "ANTHROPIC"),
    ).rejects.toMatchObject({
      name: "NoWorkspaceKeyError",
      provider: "ANTHROPIC",
    });

    delete process.env.ANTHROPIC_API_KEY;
  });

  it("RA-7600: paid / expired / zero-credit 402 still tells the owner to add their key", async () => {
    getWorkspaceForUser.mockResolvedValue({ id: "ws_1", name: "Paid Co" });
    getProviderApiKey.mockResolvedValue(null);

    await expect(resolveWorkspaceAiKey("paid_user", "ANTHROPIC")).rejects.toMatchObject({
      name: "NoWorkspaceKeyError",
      message: reportGenByokRequiredBody("ANTHROPIC"),
    });
  });
});
