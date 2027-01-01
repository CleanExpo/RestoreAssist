import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/ai/budget-guard", () => ({
  reserveWorkspaceBudget: vi.fn(),
}));

vi.mock("@/lib/usage/log-usage", () => ({
  settleAiUsage: vi.fn(),
}));

vi.mock("@/lib/ai/resolve-workspace-ai-key", () => ({
  resolveWorkspaceAiKey: vi.fn(),
}));

const messagesCreate = vi.fn();
vi.mock("@anthropic-ai/sdk", () => ({
  default: vi.fn().mockImplementation(function () {
    return ({
    messages: { create: messagesCreate },
  });
  }),
}));

import { reserveWorkspaceBudget } from "@/lib/ai/budget-guard";
import { settleAiUsage } from "@/lib/usage/log-usage";
import { resolveWorkspaceAiKey } from "@/lib/ai/resolve-workspace-ai-key";
import { enhanceReportProse } from "../ai-prose";
import type { ReportSection } from "../types";

const mockedSettle = settleAiUsage as unknown as ReturnType<typeof vi.fn>;
const mockedBudget = reserveWorkspaceBudget as unknown as ReturnType<
  typeof vi.fn
>;
// RA-6963 (BYOK) — enhanceReportProse now reads `.apiKey` off the resolver
// result, so resolved values are objects, not bare strings.
const mockedKey = resolveWorkspaceAiKey as unknown as ReturnType<typeof vi.fn>;

const sampleSections: ReportSection[] = [
  {
    heading: "Situation",
    body: "Cat 2 water damage. Class 2.",
    citations: [{ standard: "IICRC S500:2021", section: "§13" }],
  },
  {
    heading: "Scope rationale",
    body: "Extraction + LGR drying + antimicrobial.",
  },
];

beforeEach(() => {
  mockedBudget.mockReset();
  mockedKey.mockReset();
  messagesCreate.mockReset();
});

describe("enhanceReportProse", () => {
  it("degrades to original when workspace budget exhausted", async () => {
    mockedKey.mockResolvedValueOnce({ workspaceId: "ws_1", apiKey: "sk-ant-test" });
    mockedBudget.mockResolvedValueOnce({
      ok: false,
      error: "Daily budget exhausted",
      budgetUsd: 50,
      spentTodayUsd: 50,
      remainingUsd: 0,
    });

    const result = await enhanceReportProse({
      domain: "WATER",
      sections: sampleSections,
      workspaceId: "ws_1",
      userId: "u_1",
    });

    expect(result.enhanced).toBe(false);
    expect(result.degradedReason).toMatch(/BUDGET_EXCEEDED/);
    expect(result.sections).toBe(sampleSections);
    expect(messagesCreate).not.toHaveBeenCalled();
  });

  it("degrades to original when no API key is available", async () => {
    mockedBudget.mockResolvedValueOnce({
      ok: true,
      budgetUsd: 50,
      spentTodayUsd: 0,
      remainingUsd: 50,
    });
    mockedKey.mockRejectedValueOnce(new Error("no key"));

    const result = await enhanceReportProse({
      domain: "MOULD",
      sections: sampleSections,
      workspaceId: "ws_1",
      userId: "u_1",
    });

    expect(result.enhanced).toBe(false);
    expect(result.degradedReason).toBe("NO_API_KEY");
    expect(result.sections).toBe(sampleSections);
  });

  it("rewrites every section's body when model returns valid JSON", async () => {
    mockedBudget.mockResolvedValueOnce({
      ok: true,
      budgetUsd: 50,
      spentTodayUsd: 0,
      remainingUsd: 50,
    });
    mockedKey.mockResolvedValueOnce({ workspaceId: "ws_1", apiKey: "sk-ant-test" });
    messagesCreate
      .mockResolvedValueOnce({
        content: [
          { type: "text", text: '{"body":"Polished situation prose."}' },
        ],
        usage: { input_tokens: 100, output_tokens: 50 },
      })
      .mockResolvedValueOnce({
        content: [
          { type: "text", text: '{"body":"Polished scope rationale."}' },
        ],
        usage: { input_tokens: 100, output_tokens: 50 },
      });

    const result = await enhanceReportProse({
      domain: "WATER",
      sections: sampleSections,
      workspaceId: "ws_1",
      userId: "u_1",
    });

    expect(result.enhanced).toBe(true);
    expect(result.sections).toHaveLength(2);
    expect(result.sections[0].body).toBe("Polished situation prose.");
    expect(result.sections[1].body).toBe("Polished scope rationale.");
    // Citations are preserved verbatim.
    expect(result.sections[0].citations).toEqual(sampleSections[0].citations);
    expect(result.modelUsed).toMatch(/claude-haiku/);
    expect(result.costUsd).toBeGreaterThan(0);
  });

  it("settles the reservation with the real token cost after the call", async () => {
    mockedSettle.mockClear();
    mockedBudget.mockResolvedValueOnce({
      ok: true,
      budgetUsd: 50,
      spentTodayUsd: 0,
      remainingUsd: 50,
      reservationId: "res_9",
    });
    mockedKey.mockResolvedValueOnce({ workspaceId: "ws_1", apiKey: "sk-ant-test" });
    messagesCreate.mockResolvedValue({
      content: [{ type: "text", text: '{"body":"x"}' }],
      usage: { input_tokens: 1000, output_tokens: 200 },
    });

    await enhanceReportProse({
      domain: "WATER",
      sections: sampleSections,
      workspaceId: "ws_1",
      userId: "u_1",
    });

    // 2 sections x (1000 in @ $1/M + 200 out @ $5/M) = $0.004
    expect(mockedSettle).toHaveBeenCalledWith(
      "res_9",
      expect.objectContaining({
        estimatedCostUsd: expect.closeTo(0.004, 6),
        inputTokens: 2000,
        outputTokens: 400,
        success: true,
      }),
    );
    messagesCreate.mockReset();
  });

  it("holds nothing when no API key is available", async () => {
    mockedSettle.mockClear();
    mockedKey.mockRejectedValueOnce(new Error("no key"));

    await enhanceReportProse({
      domain: "MOULD",
      sections: sampleSections,
      workspaceId: "ws_1",
      userId: "u_1",
    });

    expect(mockedBudget).not.toHaveBeenCalled();
    expect(mockedSettle).not.toHaveBeenCalled();
  });

  it("keeps the estimate for a timed-out section but not for a refused one", async () => {
    mockedSettle.mockClear();
    mockedKey.mockResolvedValueOnce({ workspaceId: "ws_1", apiKey: "sk-ant-test" });
    mockedBudget.mockResolvedValueOnce({ ok: true, budgetUsd: 50, spentTodayUsd: 0, remainingUsd: 50, reservationId: "res_11" });
    messagesCreate
      .mockRejectedValueOnce(Object.assign(new Error("Request timed out"), { status: undefined }))
      .mockRejectedValueOnce(Object.assign(new Error("invalid x-api-key"), { status: 401 }));
    vi.spyOn(console, "error").mockImplementation(() => {});

    await enhanceReportProse({ domain: "WATER", sections: sampleSections, workspaceId: "ws_1", userId: "u_1" });

    expect(mockedBudget).toHaveBeenCalledWith(expect.objectContaining({ estimatedCostUsd: 0.008 }));
    expect(mockedSettle).toHaveBeenCalledWith(
      "res_11",
      expect.objectContaining({ estimatedCostUsd: 0.004, success: false }),
    );
  });

  it("says the budget check was unavailable, not that the budget is spent", async () => {
    mockedKey.mockResolvedValueOnce({ workspaceId: "ws_1", apiKey: "sk-ant-test" });
    mockedBudget.mockResolvedValueOnce({
      ok: false,
      reason: "check_unavailable",
      error: "AI budget check unavailable (datastore error)",
      budgetUsd: 50,
      spentTodayUsd: 50,
      remainingUsd: 0,
    });
    const result = await enhanceReportProse({
      domain: "WATER",
      sections: sampleSections,
      workspaceId: "ws_1",
      userId: "u_1",
    });
    expect(result.enhanced).toBe(false);
    expect(result.degradedReason).toMatch(/^BUDGET_UNAVAILABLE/);
    expect(messagesCreate).not.toHaveBeenCalled();
  });

  it("holds more for a section longer than the usual 2,000 tokens", async () => {
    mockedKey.mockResolvedValueOnce({ workspaceId: "ws_1", apiKey: "sk-ant-test" });
    mockedBudget.mockResolvedValueOnce({ ok: false, error: "AI budget exceeded" });
    const body = "word ".repeat(16_000); // 80,000 characters, about 20,000 tokens
    await enhanceReportProse({
      domain: "WATER",
      sections: [{ heading: "Situation", body }],
      workspaceId: "ws_1",
      userId: "u_1",
    });
    const held = mockedBudget.mock.calls.at(-1)?.[0].estimatedCostUsd as number;
    expect(held).toBeGreaterThan((20_000 * 1 + 400 * 5) / 1_000_000);
  });

  it("falls back per-section when one parse fails but keeps the rest", async () => {
    mockedBudget.mockResolvedValueOnce({
      ok: true,
      budgetUsd: 50,
      spentTodayUsd: 0,
      remainingUsd: 50,
    });
    mockedKey.mockResolvedValueOnce({ workspaceId: "ws_1", apiKey: "sk-ant-test" });
    messagesCreate
      .mockResolvedValueOnce({
        content: [{ type: "text", text: "this is not valid JSON" }],
        usage: { input_tokens: 100, output_tokens: 50 },
      })
      .mockResolvedValueOnce({
        content: [
          { type: "text", text: '{"body":"Polished scope rationale."}' },
        ],
        usage: { input_tokens: 100, output_tokens: 50 },
      });

    const result = await enhanceReportProse({
      domain: "WATER",
      sections: sampleSections,
      workspaceId: "ws_1",
      userId: "u_1",
    });

    expect(result.enhanced).toBe(false);
    expect(result.degradedReason).toBe("PARTIAL_PARSE_FAIL");
    // First section unchanged, second rewritten.
    expect(result.sections[0]).toEqual(sampleSections[0]);
    expect(result.sections[1].body).toBe("Polished scope rationale.");
  });

  it("strips code-fenced JSON blocks from model output", async () => {
    mockedBudget.mockResolvedValueOnce({
      ok: true,
      budgetUsd: 50,
      spentTodayUsd: 0,
      remainingUsd: 50,
    });
    mockedKey.mockResolvedValueOnce({ workspaceId: "ws_1", apiKey: "sk-ant-test" });
    messagesCreate.mockResolvedValue({
      content: [
        {
          type: "text",
          text: '```json\n{"body":"Fenced prose."}\n```',
        },
      ],
      usage: { input_tokens: 100, output_tokens: 50 },
    });

    const result = await enhanceReportProse({
      domain: "STORM",
      sections: [sampleSections[0]],
      workspaceId: "ws_1",
      userId: "u_1",
    });

    expect(result.enhanced).toBe(true);
    expect(result.sections[0].body).toBe("Fenced prose.");
  });

  it("holds the budget of the workspace that owns the key, even when the caller has none", async () => {
    mockedKey.mockResolvedValueOnce({ workspaceId: "ws_org_owner", apiKey: "sk-ant-test" });
    mockedBudget.mockResolvedValueOnce({ ok: true, budgetUsd: 50, spentTodayUsd: 0, remainingUsd: 50, reservationId: "res_12" });
    messagesCreate.mockResolvedValue({
      content: [{ type: "text", text: '{"body":"ok"}' }],
      usage: { input_tokens: 10, output_tokens: 10 },
    });

    const result = await enhanceReportProse({
      domain: "WATER",
      sections: [sampleSections[0]],
      workspaceId: null,
      userId: "u_1",
    });

    expect(mockedBudget).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: "ws_org_owner" }));
    expect(result.enhanced).toBe(true);
  });
});
