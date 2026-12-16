import { describe, expect, it } from "vitest";
import { estimateCostUsd, estimateModelCostUsd, modelRates } from "../model-pricing";
import { estimateVisionCost } from "../../ai/byok-client";
import { estimateManifestCost } from "../../ai/contents-manifest";

const M = 1_000_000;

describe("one rate table for every offered model", () => {
  it("prices Gemini 3.1 Pro at Google's listed rates, with the long-prompt tier over 200K", () => {
    expect(estimateCostUsd("GOOGLE", "gemini-3.1-pro", 200_000, M)).toBeCloseTo(0.4 + 12, 6);
    expect(estimateCostUsd("GOOGLE", "gemini-3.1-pro", 200_001, M)).toBeCloseTo(0.800004 + 18, 6);
  });

  it.each(["gpt-5.4", "gpt-5.4-mini", "gemini-3.1-flash"])(
    "%s has an explicit rate, never a cheaper generic provider default",
    (model) => {
      const provider = model.startsWith("gpt") ? "OPENAI" : "GOOGLE";
      expect(modelRates(provider, model)).toBeDefined();
      expect(estimateCostUsd(provider, model, M, M)).toBeGreaterThanOrEqual(provider === "OPENAI" ? 12.5 : 6.25);
    },
  );

  it("an unknown model pays its provider's highest configured rates", () => {
    const openaiMax = Math.max(
      ...["gpt-4o", "gpt-4o-mini", "gpt-5.4", "gpt-5.4-mini"].map((m) => estimateCostUsd("OPENAI", m, M, M)),
    );
    expect(estimateCostUsd("OPENAI", "gpt-unknown", M, M)).toBeGreaterThanOrEqual(openaiMax);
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
    expect(estimatedCostUsd).toBeCloseTo(0.0815, 4); // 3800 in × $5 + 2500 out × $25 per MTok
  });
});
