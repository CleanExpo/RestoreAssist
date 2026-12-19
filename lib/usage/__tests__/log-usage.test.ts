import { describe, expect, it } from "vitest";
import { estimateCostUsd } from "../log-usage";

/**
 * Pricing characterisation for MODEL_PRICING (private — asserted via the public
 * estimateCostUsd). RA-1087 precursor: the Live Teacher runs claude-opus-4-7
 * (lib/live-teacher/claude-cloud.ts), tallied at $5/$25 per MTok. Without an
 * explicit table entry a logAiUsage call would fall through to the ANTHROPIC
 * default ($3/$15 haiku baseline) and misprice the run.
 */
describe("estimateCostUsd — Anthropic model pricing", () => {
  it("prices claude-opus-4-7 at $5/$25 per million tokens", () => {
    // 1M input + 1M output → 5.0 + 25.0 = 30.0
    expect(
      estimateCostUsd("ANTHROPIC", "claude-opus-4-7", 1_000_000, 1_000_000),
    ).toBe(30.0);
  });

  it("does NOT fall through to the haiku default ($3/$15) for opus-4-7", () => {
    const defaulted = estimateCostUsd(
      "ANTHROPIC",
      "some-unknown-model",
      1_000_000,
      1_000_000,
    );
    const opus47 = estimateCostUsd(
      "ANTHROPIC",
      "claude-opus-4-7",
      1_000_000,
      1_000_000,
    );
    // An unknown model pays the provider's highest configured rates ($15/$75).
    expect(defaulted).toBe(90.0);
    expect(opus47).not.toBe(defaulted);
  });

  it("prices opus-4-7 identically to opus-4-8 (both $5/$25)", () => {
    const opus47 = estimateCostUsd(
      "ANTHROPIC",
      "claude-opus-4-7",
      500_000,
      200_000,
    );
    const opus48 = estimateCostUsd(
      "ANTHROPIC",
      "claude-opus-4-8",
      500_000,
      200_000,
    );
    expect(opus47).toBe(opus48);
  });
  it.each([
    ["claude-fable-5-2", 48.0],
    ["claude-opus-5-5", 24.0],
    ["claude-sonnet-5-5", 12.0],
    // A 1M-token prompt is over Haiku 5.5's 100K threshold: $0.50 + $2.50.
    ["claude-haiku-5-5", 3.0],
  ])("prices %s per official docs (1M in + 1M out = $%d)", (model, expected) => {
    expect(estimateCostUsd("ANTHROPIC", model, 1_000_000, 1_000_000)).toBeCloseTo(
      expected,
      6,
    );
  });

  it("prices claude-haiku-5-5 at the 5x tier when the prompt exceeds 100K tokens", () => {
    // At or under 100K prompt tokens: $0.10 in + $0.50 out per MTok.
    expect(
      estimateCostUsd("ANTHROPIC", "claude-haiku-5-5", 100_000, 1_000_000),
    ).toBeCloseTo(0.01 + 0.5, 6);
    // Over 100K: $0.50 in + $2.50 out per MTok.
    expect(
      estimateCostUsd("ANTHROPIC", "claude-haiku-5-5", 100_001, 1_000_000),
    ).toBeCloseTo(0.0500005 + 2.5, 6);
  });
});

describe("estimateCostUsd — Opus 4.6", () => {
  it("prices claude-opus-4-6 at $5/$25 per MTok, not the Sonnet fallback", () => {
    expect(
      estimateCostUsd("ANTHROPIC", "claude-opus-4-6", 1_000_000, 1_000_000),
    ).toBeCloseTo(30, 6);
  });
});
