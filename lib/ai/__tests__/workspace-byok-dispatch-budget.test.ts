import { describe, it, expect, vi, beforeEach } from "vitest";

// ─── Collaborator mocks ──────────────────────────────────────────────────────
const getProviderApiKey = vi.fn();
vi.mock("../../workspace/provider-connections", () => ({
  getProviderApiKey: (...args: unknown[]) => getProviderApiKey(...args),
}));

const byokDispatch = vi.fn();
vi.mock("../byok-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../byok-client")>()),
  byokDispatch: (...args: unknown[]) => byokDispatch(...args),
}));

const checkWorkspaceBudget = vi.fn();
vi.mock("../budget-guard", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../budget-guard")>();
  return {
    ...actual,
    checkWorkspaceBudget: (...args: unknown[]) =>
      checkWorkspaceBudget(...args),
    // The dispatchers reserve (check + hold) in one step; the same spy
    // decides the outcome, and a pass carries a reservation id.
    reserveWorkspaceBudget: async (...args: unknown[]) => {
      const r = await checkWorkspaceBudget(...args);
      return r?.ok ? { ...r, reservationId: "res_1" } : r;
    },
  };
});

const logAiUsage = vi.fn();
vi.mock("../../usage/log-usage", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../usage/log-usage")>();
  return {
    ...actual,
    logAiUsage: (...args: unknown[]) => logAiUsage(...args),
    // Settling a reservation records the same usage on the reserved row.
    settleAiUsage: (_id: string, usage: unknown) => logAiUsage(usage),
  };
});

import { workspaceByokDispatch, workspaceRouteAiRequest } from "../workspace-byok-dispatch";

beforeEach(() => {
  getProviderApiKey.mockReset();
  byokDispatch.mockReset();
  checkWorkspaceBudget.mockReset();
  logAiUsage.mockReset();
});

const BASE_REQ = {
  workspaceId: "ws_1",
  model: "claude-sonnet-4-6" as const,
  systemPrompt: "sys",
  userPrompt: "hello",
};

describe("workspaceByokDispatch — central budget enforcement", () => {
  it("throws BudgetExceededError (per_call_cap) and does NOT dispatch or log", async () => {
    getProviderApiKey.mockResolvedValue("sk-live");
    // report_drafting cap is $2.0; force estimate over cap with a huge prompt.
    const hugePrompt = "x".repeat(4_000_000); // ~1M input tokens → well over $2

    await expect(
      workspaceByokDispatch({
        ...BASE_REQ,
        userPrompt: hugePrompt,
        taskType: "report_drafting",
      }),
    ).rejects.toMatchObject({
      name: "BudgetExceededError",
      reason: "per_call_cap",
    });

    expect(byokDispatch).not.toHaveBeenCalled();
    expect(logAiUsage).not.toHaveBeenCalled();
    // per_call_cap short-circuits before the daily check runs.
    expect(checkWorkspaceBudget).not.toHaveBeenCalled();
  });

  it("throws BudgetExceededError (over_budget) when the daily check rejects", async () => {
    getProviderApiKey.mockResolvedValue("sk-live");
    checkWorkspaceBudget.mockResolvedValue({
      ok: false,
      reason: "over_budget",
      error: "Workspace AI budget exceeded: ... Resets at 00:00 UTC.",
      budgetUsd: 50,
      spentTodayUsd: 50,
      remainingUsd: 0,
    });

    await expect(
      workspaceByokDispatch({ ...BASE_REQ, taskType: "fast_classification" }),
    ).rejects.toMatchObject({
      name: "BudgetExceededError",
      reason: "over_budget",
    });

    expect(byokDispatch).not.toHaveBeenCalled();
    expect(logAiUsage).not.toHaveBeenCalled();
  });

  it("throws BudgetExceededError (check_unavailable) when the guard fails closed", async () => {
    getProviderApiKey.mockResolvedValue("sk-live");
    checkWorkspaceBudget.mockResolvedValue({
      ok: false,
      reason: "check_unavailable",
      error:
        "AI budget check unavailable (datastore error); request blocked to prevent uncapped spend",
      budgetUsd: 50,
      spentTodayUsd: 50,
      remainingUsd: 0,
    });

    await expect(
      workspaceByokDispatch({ ...BASE_REQ, taskType: "fast_classification" }),
    ).rejects.toMatchObject({
      name: "BudgetExceededError",
      reason: "check_unavailable",
    });
    expect(byokDispatch).not.toHaveBeenCalled();
  });

  it("takes the refusal kind from the guard's reason, not its wording", async () => {
    getProviderApiKey.mockResolvedValue("sk-live");
    checkWorkspaceBudget.mockResolvedValue({
      ok: false,
      reason: "check_unavailable",
      error: "Workspace AI budget exceeded wording from a busy database",
      budgetUsd: 50,
      spentTodayUsd: 50,
      remainingUsd: 0,
    });

    await expect(
      workspaceByokDispatch({ ...BASE_REQ, taskType: "fast_classification" }),
    ).rejects.toMatchObject({ reason: "check_unavailable" });
  });

  it("skips the daily check when the policy opts out (requiresBudgetCheck false)", async () => {
    getProviderApiKey.mockResolvedValue("sk-live");
    byokDispatch.mockResolvedValue({
      text: "ok",
      model: "claude-sonnet-4-6",
      provider: "anthropic",
      usage: { inputTokens: 10, outputTokens: 5 },
    });

    // support_response_draft: requiresBudgetCheck === false.
    const res = await workspaceByokDispatch({
      ...BASE_REQ,
      taskType: "support_response_draft",
    });

    expect(res.text).toBe("ok");
    expect(checkWorkspaceBudget).not.toHaveBeenCalled();
    expect(byokDispatch).toHaveBeenCalledTimes(1);
    expect(logAiUsage).toHaveBeenCalledTimes(1);
  });

  it("runs the daily check and dispatches when under budget", async () => {
    getProviderApiKey.mockResolvedValue("sk-live");
    checkWorkspaceBudget.mockResolvedValue({
      ok: true,
      budgetUsd: 50,
      spentTodayUsd: 1,
      remainingUsd: 49,
    });
    byokDispatch.mockResolvedValue({
      text: "ok",
      model: "claude-sonnet-4-6",
      provider: "anthropic",
      usage: { inputTokens: 10, outputTokens: 5 },
    });

    const res = await workspaceByokDispatch({
      ...BASE_REQ,
      taskType: "fast_classification",
    });

    expect(res.text).toBe("ok");
    expect(checkWorkspaceBudget).toHaveBeenCalledTimes(1);
    expect(byokDispatch).toHaveBeenCalledTimes(1);
    expect(logAiUsage).toHaveBeenCalledTimes(1);
  });

  it("asks the provider for exactly the output limit the budget check priced", async () => {
    getProviderApiKey.mockResolvedValue("sk-live");
    checkWorkspaceBudget.mockResolvedValue({ ok: true, budgetUsd: 50, spentTodayUsd: 1, remainingUsd: 49 });
    byokDispatch.mockResolvedValue({
      text: "ok",
      model: "claude-sonnet-4-6",
      provider: "anthropic",
      usage: { inputTokens: 10, outputTokens: 5 },
    });
    await workspaceByokDispatch({ ...BASE_REQ, taskType: "fast_classification" });
    const sent = byokDispatch.mock.calls[0][0] as { maxTokens?: number };
    const { estimatePreCallTokens } = await import("../workspace-byok-dispatch");
    const { getAiTaskPolicy } = await import("../task-policy");
    const priced = estimatePreCallTokens(
      BASE_REQ,
      BASE_REQ.model,
      getAiTaskPolicy("fast_classification" as never)?.maxOutputTokens,
    ).outputTokens;
    expect(sent.maxTokens).toBe(priced);
    expect(sent.maxTokens).not.toBe(4096);
  });
});

describe("workspaceRouteAiRequest", () => {
  it("returns the cost it logged against the budget, so the manifest can show it", async () => {
    getProviderApiKey.mockResolvedValue("sk-live");
    checkWorkspaceBudget.mockResolvedValue({ ok: true, budgetUsd: 50, spentTodayUsd: 1, remainingUsd: 49 });
    byokDispatch.mockResolvedValue({
      text: "ok",
      model: "claude-sonnet-4-6",
      provider: "anthropic",
      usage: { inputTokens: 1_000_000, outputTokens: 0 },
    });
    const res = await workspaceRouteAiRequest(
      "ws_1",
      { taskType: "contents_manifest", systemPrompt: "s", userPrompt: "u" } as never,
      { preferredModel: "claude-sonnet-4-6" },
    );
    expect(res.estimatedCostUsd).toBeCloseTo(3, 6);
    expect(logAiUsage.mock.calls[0][0]).toMatchObject({ estimatedCostUsd: res.estimatedCostUsd });
  });
});

describe("estimatePreCallTokens", () => {
  it("counts images, using the high-resolution tier for Claude 5.x", async () => {
    const { estimatePreCallTokens } = await import("../workspace-byok-dispatch");
    const req = {
      systemPrompt: "",
      userPrompt: "x".repeat(400),
      visionInputs: [{}, {}],
    };
    expect(estimatePreCallTokens(req, "claude-haiku-5-5", 1024).inputTokens).toBe(
      100 + 2 * 4784,
    );
    expect(estimatePreCallTokens(req, "claude-sonnet-4-6", 1024).inputTokens).toBe(
      100 + 2 * 1600,
    );
  });

  it("counts GPT-5.4 images at OpenAI's high-detail limit, not the 1,600 default", async () => {
    const { estimatePreCallTokens } = await import("../workspace-byok-dispatch");
    const images = [{}, {}];

    // 2,500 patches x 1.2, for the `detail: "high"` the BYOK client sends.
    for (const model of ["gpt-5.4", "gpt-5.4-mini"]) {
      expect(
        estimatePreCallTokens({ visionInputs: images }, model, undefined)
          .inputTokens,
      ).toBe(2 * 3000);
    }
    // Gemini 3 defaults to 1,120 per image, inside the shared default.
    expect(
      estimatePreCallTokens({ visionInputs: images }, "gemini-3.1-pro-preview", undefined)
        .inputTokens,
    ).toBe(2 * 1600);
  });

  it("uses the output limit the request asks for, falling back to the policy", async () => {
    const { estimatePreCallTokens } = await import("../workspace-byok-dispatch");
    expect(
      estimatePreCallTokens({ maxTokens: 8192 }, "claude-opus-5-5", 1024).outputTokens,
    ).toBe(8192);
    expect(estimatePreCallTokens({}, "claude-opus-5-5", 2048).outputTokens).toBe(2048);
    expect(estimatePreCallTokens({}, "claude-opus-5-5", undefined).outputTokens).toBe(4096);
  });
});

describe("workspaceByokDispatch — what a failed call counts", () => {
  const okBudget = { ok: true, budgetUsd: 50, spentTodayUsd: 0, remainingUsd: 50 };

  it("counts nothing for a refusal the provider doesn't bill (bad key)", async () => {
    getProviderApiKey.mockResolvedValue("sk-live");
    checkWorkspaceBudget.mockResolvedValue(okBudget);
    byokDispatch.mockRejectedValue(Object.assign(new Error("401 invalid x-api-key"), { status: 401 }));
    await expect(workspaceByokDispatch(BASE_REQ)).rejects.toThrow();
    expect(logAiUsage).toHaveBeenCalledWith(
      expect.objectContaining({ success: false, errorType: "auth", estimatedCostUsd: 0 }),
    );
  });

  it("keeps the reserved estimate for a timeout, which may have been billed", async () => {
    getProviderApiKey.mockResolvedValue("sk-live");
    checkWorkspaceBudget.mockResolvedValue(okBudget);
    byokDispatch.mockRejectedValue(new Error("request timeout"));
    await expect(workspaceByokDispatch(BASE_REQ)).rejects.toThrow();
    const logged = logAiUsage.mock.calls.at(-1)?.[0] as { errorType: string; estimatedCostUsd: number };
    expect(logged.errorType).toBe("timeout");
    expect(logged.estimatedCostUsd).toBeGreaterThan(0);
  });
});
