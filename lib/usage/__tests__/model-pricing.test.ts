import { afterEach, describe, expect, it, vi } from "vitest";
import { estimateCostUsd, estimateModelCostUsd, modelRates } from "../model-pricing";
import { byokDispatch, estimateVisionCost } from "../../ai/byok-client";
import { estimateManifestCost } from "../../ai/contents-manifest";

const M = 1_000_000;

describe("one rate table for every offered model", () => {
  it("prices Gemini 3.1 Pro at Google's listed rates, with the long-prompt tier over 200K", () => {
    expect(estimateCostUsd("GOOGLE", "gemini-3.1-pro-preview", 200_000, M)).toBeCloseTo(0.4 + 12, 6);
    expect(estimateCostUsd("GOOGLE", "gemini-3.1-pro-preview", 200_001, M)).toBeCloseTo(0.800004 + 18, 6);
  });

  it("prices GPT-5.4 and GPT-5.4 Mini at OpenAI's listed rates", () => {
    expect(modelRates("OPENAI", "gpt-5.4")).toEqual({ inputPerMillion: 2.5, outputPerMillion: 15 });
    expect(modelRates("OPENAI", "gpt-5.4-mini")).toEqual({ inputPerMillion: 0.75, outputPerMillion: 4.5 });
  });

  it("GPT-5.4 prompts over 272K tokens pay 2x input and 1.5x output", () => {
    expect(estimateCostUsd("OPENAI", "gpt-5.4", 272_000, M)).toBeCloseTo(0.68 + 15, 6);
    expect(estimateCostUsd("OPENAI", "gpt-5.4", 400_000, M)).toBeCloseTo(2 + 22.5, 6);
  });

  it("Gemini 3.1 Flash has a rate of its own (no list price found: Google's highest here)", () => {
    expect(modelRates("GOOGLE", "gemini-3.8-flash")).toEqual({ inputPerMillion: 4, outputPerMillion: 18 });
  });

  it("an unknown model pays its provider's highest configured rates", () => {
    expect(estimateCostUsd("OPENAI", "gpt-unknown", M, M)).toBeCloseTo(5 + 22.5, 6);
    expect(estimateCostUsd("GOOGLE", "gemini-unknown", M, M)).toBeCloseTo(4 + 18, 6);
  });

  it("vision estimates use each model's own rates (no flat discount)", () => {
    for (const model of ["claude-haiku-5-5", "claude-opus-5-5", "claude-sonnet-5-5", "gpt-5.4-mini"] as const) {
      expect(estimateVisionCost(model, 1)).toBeCloseTo(estimateModelCostUsd(model, 2000, 2000), 10);
    }
    // Haiku 5.5 at $0.10/$0.50: 2000 in + 2000 out = 0.0002 + 0.001.
    expect(estimateVisionCost("claude-haiku-5-5", 1)).toBeCloseTo(0.0012, 10);
  });

  it("the contents-manifest disclosure uses the same table (Opus 4.6 at $5/$25)", () => {
    const { estimatedCostUsd } = estimateManifestCost(2, "claude-opus-4-6" as never);
    expect(estimatedCostUsd).toBeCloseTo(0.0825, 4); // 4000 in × $5 + 2500 out × $25 per MTok
  });
});

it("prices 20 high-resolution manifest photos with the generation output cap", () => {
  const model = "claude-opus-5-5";
  expect(estimateManifestCost(20, model).estimatedCostUsd).toBeCloseTo(
    estimateModelCostUsd(model, 20 * 4784 + 800, 8192), 4,
  );
});

describe("Gemini usage", () => {
  afterEach(() => vi.unstubAllGlobals());

  async function dispatchWithUsage(usageMetadata: Record<string, number>) {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: "ok" }] } }],
          usageMetadata,
        }),
      }),
    );
    return byokDispatch({
      model: "gemini-3.1-pro-preview",
      apiKey: "test-key",
      systemPrompt: "s",
      userPrompt: "u",
    });
  }

  it("leaves usage undefined for empty metadata so the estimate applies", async () => {
    const res = await dispatchWithUsage({});
    expect(res.usage).toBeUndefined();
  });

  it("counts thinking tokens as output, since Google bills them", async () => {
    const res = await dispatchWithUsage({
      promptTokenCount: 100,
      candidatesTokenCount: 20,
      thoughtsTokenCount: 300,
    });
    expect(res.usage).toEqual({ inputTokens: 100, outputTokens: 320 });
  });
});
