/**
 * AI failure modes: the job must never crash the process when AI is
 * unavailable. Each case must surface a clear, catchable Error (callers
 * decide to continue without AI) and must never reach a provider.
 *
 * Daily spending limit is covered by budget-guard.test.ts and
 * workspace-byok-dispatch-budget.test.ts. Missing platform key fallback is
 * covered by ra8908-platform-key-default-deny.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const getProviderApiKey = vi.fn();
vi.mock("../../workspace/provider-connections", () => ({
  getProviderApiKey: (...args: unknown[]) => getProviderApiKey(...args),
}));

const providerCreate = vi.hoisted(() => vi.fn());
vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    messages = { create: providerCreate };
  },
}));

const logAiUsage = vi.fn();
vi.mock("../../usage/log-usage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../usage/log-usage")>();
  return {
    ...actual,
    logAiUsage: (...a: unknown[]) => logAiUsage(...a),
    settleAiUsage: (_id: string, usage: unknown) => logAiUsage(usage),
  };
});

vi.mock("../budget-guard", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../budget-guard")>();
  return {
    ...actual,
    checkWorkspaceBudget: vi.fn().mockResolvedValue({ ok: true, budgetUsd: 50, spentTodayUsd: 0, remainingUsd: 50 }),
    reserveWorkspaceBudget: vi.fn().mockResolvedValue({ ok: true, budgetUsd: 50, spentTodayUsd: 0, remainingUsd: 50, reservationId: "res_1" }),
  };
});

import { workspaceByokDispatch } from "../workspace-byok-dispatch";
import { byokDispatch } from "../byok-client";

const BASE = {
  workspaceId: "ws_1",
  systemPrompt: "sys",
  userPrompt: "hello",
};

beforeEach(() => {
  getProviderApiKey.mockReset();
  providerCreate.mockReset();
  logAiUsage.mockReset();
});

describe("AI unavailable: no customer key", () => {
  it("throws a clear settings message and never calls the provider", async () => {
    getProviderApiKey.mockResolvedValue(null);
    await expect(
      workspaceByokDispatch({ ...BASE, model: "claude-sonnet-5-5" }),
    ).rejects.toThrow(/No active ANTHROPIC API key configured/);
    expect(providerCreate).not.toHaveBeenCalled();
  });

  it("byokDispatch rejects a blank key", async () => {
    await expect(
      byokDispatch({ ...BASE, model: "claude-haiku-5-5", apiKey: "  " }),
    ).rejects.toThrow(/API key is required/);
    expect(providerCreate).not.toHaveBeenCalled();
  });
});

describe("AI unavailable: revoked or invalid key", () => {
  it("rethrows the provider 401, logs a failed call classified as auth", async () => {
    getProviderApiKey.mockResolvedValue("sk-revoked");
    providerCreate.mockRejectedValue(new Error("401 invalid x-api-key"));
    await expect(
      workspaceByokDispatch({ ...BASE, model: "claude-opus-5-5" }),
    ).rejects.toThrow(/401/);
    expect(logAiUsage).toHaveBeenCalledWith(
      expect.objectContaining({ success: false, errorType: "auth" }),
    );
  });
});

describe("AI unavailable: unsupported or retired model saved on a workspace", () => {
  it("byokDispatch rejects with the allowlist message before any provider call", async () => {
    await expect(
      byokDispatch({
        ...BASE,
        model: "claude-3-opus-20240229" as never,
        apiKey: "sk-test",
      }),
    ).rejects.toThrow(/not in the BYOK allowlist/);
    expect(providerCreate).not.toHaveBeenCalled();
  });

  it("workspaceByokDispatch surfaces the same catchable error and logs the failure", async () => {
    getProviderApiKey.mockResolvedValue("sk-test");
    await expect(
      workspaceByokDispatch({
        ...BASE,
        model: "claude-retired-9-9" as never,
      }),
    ).rejects.toThrow(/not in the BYOK allowlist/);
    expect(providerCreate).not.toHaveBeenCalled();
    expect(logAiUsage).toHaveBeenCalledWith(
      expect.objectContaining({ success: false }),
    );
  });
});
