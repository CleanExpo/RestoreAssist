/**
 * RA-9232 kinds invalid-usage, insufficient-hold and inconsistent-receipt in
 * the assessment prose layer.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/ai/budget-guard", () => ({ reserveWorkspaceBudget: vi.fn() }));
vi.mock("@/lib/usage/log-usage", () => ({ settleAiUsage: vi.fn() }));
vi.mock("@/lib/ai/resolve-workspace-ai-key", () => ({ resolveWorkspaceAiKey: vi.fn() }));

const messagesCreate = vi.fn();
vi.mock("@anthropic-ai/sdk", () => ({
  default: vi.fn().mockImplementation(function () {
    return { messages: { create: messagesCreate } };
  }),
}));

import { reserveWorkspaceBudget } from "@/lib/ai/budget-guard";
import { settleAiUsage } from "@/lib/usage/log-usage";
import { resolveWorkspaceAiKey } from "@/lib/ai/resolve-workspace-ai-key";
import { estimateModelCostUsd } from "@/lib/usage/model-pricing";
import { enhanceReportProse } from "../ai-prose";

const mockedSettle = settleAiUsage as unknown as ReturnType<typeof vi.fn>;
const mockedBudget = reserveWorkspaceBudget as unknown as ReturnType<typeof vi.fn>;
const mockedKey = resolveWorkspaceAiKey as unknown as ReturnType<typeof vi.fn>;

const one = [{ heading: "h", body: "Cat 2 water." }];

beforeEach(() => {
  mockedSettle.mockReset();
  mockedBudget.mockReset().mockResolvedValue({ ok: true, budgetUsd: 50, spentTodayUsd: 0, remainingUsd: 50, reservationId: "res_1" });
  mockedKey.mockReset().mockResolvedValue({ workspaceId: "ws_1", apiKey: "sk-ant-test" });
  messagesCreate.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

const heldUsd = () => mockedBudget.mock.calls[0][0].estimatedCostUsd as number;
const settledUsd = () => mockedSettle.mock.calls[0][1].estimatedCostUsd as number;

describe("kind invalid-usage: a 200 with empty counters keeps that section's hold", () => {
  it.each([
    ["empty", {}],
    ["negative", { input_tokens: -500, output_tokens: 2 }],
  ])("%s usage settles at the hold, not $0", async (_n, usage) => {
    messagesCreate.mockResolvedValue({ content: [{ type: "text", text: '{"body":"x"}' }], usage });
    await enhanceReportProse({ domain: "WATER", sections: one, workspaceId: "ws_1", userId: "u_1" });
    expect(settledUsd()).toBeCloseTo(heldUsd(), 12);
    expect(settledUsd()).toBeGreaterThan(0);
  });
});

describe("kind insufficient-hold: a token-dense section is held at its worst case", () => {
  it("holds at least 3200 input tokens plus the output cap for \"1 \" x 3000", async () => {
    messagesCreate.mockResolvedValue({
      content: [{ type: "text", text: '{"body":"x"}' }],
      usage: { input_tokens: 3200, output_tokens: 400 },
    });
    await enhanceReportProse({
      domain: "WATER",
      sections: [{ heading: "h", body: "1 ".repeat(3000) }],
      workspaceId: "ws_1",
      userId: "u_1",
    });
    expect(heldUsd()).toBeGreaterThanOrEqual(estimateModelCostUsd("claude-haiku-4-5-20251001", 3200, 400));
  });
});

describe("kind inconsistent-receipt: the returned cost is the settled cost", () => {
  it("reports an uncertain (HTTP 500) section's hold to the receipt, not $0", async () => {
    messagesCreate.mockRejectedValue(Object.assign(new Error("server error"), { status: 500 }));
    const result = await enhanceReportProse({ domain: "WATER", sections: one, workspaceId: "ws_1", userId: "u_1" });
    expect(settledUsd()).toBeGreaterThan(0);
    expect(result.costUsd).toBeCloseTo(settledUsd(), 12);
  });

  it("reports the same figure under pilot accounting, where nothing is settled", async () => {
    messagesCreate.mockRejectedValue(Object.assign(new Error("server error"), { status: 500 }));
    const result = await enhanceReportProse({
      domain: "WATER",
      sections: one,
      workspaceId: "ws_1",
      userId: "u_1",
      pilotAccounting: true,
    });
    expect(mockedSettle).not.toHaveBeenCalled();
    expect(result.costUsd).toBeGreaterThan(0);
  });
});
