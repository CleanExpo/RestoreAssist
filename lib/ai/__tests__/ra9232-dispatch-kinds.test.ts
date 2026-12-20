/**
 * RA-9232 kinds invalid-usage and insufficient-hold at the two workspace
 * dispatchers: unusable usage is charged at the hold, and the hold covers the
 * worst case of the prompt actually sent.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const getProviderApiKey = vi.fn();
vi.mock("../../workspace/provider-connections", () => ({
  getProviderApiKey: (...args: unknown[]) => getProviderApiKey(...args),
}));

const byokDispatch = vi.fn();
vi.mock("../byok-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../byok-client")>()),
  byokDispatch: (...args: unknown[]) => byokDispatch(...args),
}));

const routeAiRequest = vi.fn();
vi.mock("../model-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../model-router")>()),
  routeAiRequest: (...args: unknown[]) => routeAiRequest(...args),
}));

const reserved: number[] = [];
vi.mock("../budget-guard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../budget-guard")>()),
  reserveWorkspaceBudget: async (args: { estimatedCostUsd: number }) => {
    reserved.push(args.estimatedCostUsd);
    return { ok: true, budgetUsd: 50, spentTodayUsd: 0, remainingUsd: 50, reservationId: "res_1" };
  },
}));

const settled: Array<{ estimatedCostUsd: number }> = [];
vi.mock("../../usage/log-usage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../usage/log-usage")>()),
  logAiUsage: (u: { estimatedCostUsd: number }) => settled.push(u),
  settleAiUsage: async (_id: string, u: { estimatedCostUsd: number }) => {
    settled.push(u);
    return true;
  },
}));

import { workspaceByokDispatch, workspaceRouteAiRequest } from "../workspace-byok-dispatch";
import { estimateModelCostUsd } from "../../usage/model-pricing";

beforeEach(() => {
  reserved.length = 0;
  settled.length = 0;
  getProviderApiKey.mockReset().mockResolvedValue("sk-test");
  byokDispatch.mockReset();
  routeAiRequest.mockReset();
});

const REQ = { workspaceId: "ws_1", model: "claude-sonnet-4-6" as const, systemPrompt: "s", userPrompt: "hello" };

describe("kind invalid-usage: a 200 with unusable usage keeps the hold", () => {
  it.each([
    ["empty usage", {}],
    ["negative input", { inputTokens: -500, outputTokens: 2 }],
  ])("workspaceByokDispatch: %s is charged at the hold, never $0 or less", async (_n, usage) => {
    byokDispatch.mockResolvedValue({ text: "ok", usage, model: "claude-sonnet-4-6" });
    const res = await workspaceByokDispatch(REQ);
    expect(reserved[0]).toBeGreaterThan(0);
    expect(settled[0].estimatedCostUsd).toBe(reserved[0]);
    expect(res.estimatedCostUsd).toBe(reserved[0]);
  });

  it.each([
    ["empty usage", {}],
    ["negative input", { inputTokens: -500, outputTokens: 2 }],
  ])("workspaceRouteAiRequest: %s is charged at the hold, never $0 or less", async (_n, usage) => {
    routeAiRequest.mockResolvedValue({
      text: "ok",
      usage,
      model: "claude-sonnet-4-6",
      tier: "premium",
      estimatedCostUsd: -0.00147,
    });
    const res = await workspaceRouteAiRequest("ws_1", { taskType: "contents_manifest", userPrompt: "hello" } as never);
    expect(reserved[0]).toBeGreaterThan(0);
    expect(settled[0].estimatedCostUsd).toBe(reserved[0]);
    expect(res.estimatedCostUsd).toBe(reserved[0]);
  });
});

describe("kind insufficient-hold: the hold is the worst case of the call", () => {
  it("covers a token-dense prompt at its byte bound plus the full output limit", async () => {
    const dense = "1 ".repeat(3000);
    byokDispatch.mockResolvedValue({ text: "ok", usage: { inputTokens: 10, outputTokens: 1 }, model: "claude-sonnet-4-6" });
    await workspaceByokDispatch({ ...REQ, userPrompt: dense, maxTokens: 400 });
    expect(reserved[0]).toBeGreaterThanOrEqual(estimateModelCostUsd("claude-sonnet-4-6", 3200, 400));
  });
});
