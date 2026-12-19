/**
 * Model rates per million tokens: the one table for usage logs, budget
 * checks, vision estimates and the contents-manifest cost disclosure. Pure,
 * so any module can import it without loading the database client.
 */

/** AI provider enum — mirrors Prisma AiProvider */
export type AiProvider = "ANTHROPIC" | "OPENAI" | "GOOGLE" | "GEMMA";

/**
 * Estimate USD cost for a given provider/model based on public pricing.
 * Used when the AI SDK does not return cost directly.
 * Prices as of 2026-04 (per million tokens).
 */
export function estimateCostUsd(
  provider: AiProvider,
  model: string,
  inputTokens: number,
  outputTokens: number,
): number {
  const pricing = modelRates(provider, model, inputTokens);
  if (!pricing) return 0;
  return (
    (inputTokens / 1_000_000) * pricing.inputPerMillion +
    (outputTokens / 1_000_000) * pricing.outputPerMillion
  );
}

/**
 * The same estimate for a model named alone: its provider comes from the
 * model name. The one rate table for usage logs, budget checks, vision
 * estimates and the contents-manifest cost shown before generating.
 */
export function estimateModelCostUsd(model: string, inputTokens: number, outputTokens: number): number {
  return estimateCostUsd(providerForModel(model), model, inputTokens, outputTokens);
}

export function providerForModel(model: string): AiProvider {
  if (model.startsWith("claude")) return "ANTHROPIC";
  if (model.startsWith("gemini")) return "GOOGLE";
  if (model.startsWith("gpt") || /^o\d/.test(model)) return "OPENAI";
  return "GEMMA";
}

/**
 * Per-million rates for a model and prompt length. A model with no rate of
 * its own is charged at its provider's highest configured rates: a budget
 * check must never treat an unknown model as cheap.
 */
export function modelRates(provider: AiProvider, model: string, inputTokens = 0): ModelPricing | undefined {
  // Haiku 5.5 is priced by prompt length: prompts over 100K tokens pay 5x.
  if (provider === "ANTHROPIC" && model === "claude-haiku-5-5" && isLongHaikuPrompt(inputTokens)) {
    return HAIKU_5_5_LONG_PROMPT_PRICING;
  }
  if (provider === "GOOGLE" && model === "gemini-3.1-pro" && inputTokens > 200_000) {
    return GEMINI_3_1_PRO_LONG_PROMPT_PRICING;
  }
  if (provider === "OPENAI" && model === "gpt-5.4" && inputTokens > 272_000) {
    return GPT_5_4_LONG_PROMPT_PRICING;
  }
  return MODEL_PRICING[provider]?.[model] ?? providerCeiling(provider);
}

function providerCeiling(provider: AiProvider): ModelPricing | undefined {
  if (provider === "GEMMA") return GEMMA_PRICING;
  const rates = [
    ...Object.values(MODEL_PRICING[provider] ?? {}),
    ...(provider === "ANTHROPIC" ? [HAIKU_5_5_LONG_PROMPT_PRICING] : []),
    ...(provider === "GOOGLE" ? [GEMINI_3_1_PRO_LONG_PROMPT_PRICING] : []),
    ...(provider === "OPENAI" ? [GPT_5_4_LONG_PROMPT_PRICING] : []),
  ];
  if (rates.length === 0) return undefined;
  return {
    inputPerMillion: Math.max(...rates.map((r) => r.inputPerMillion)),
    outputPerMillion: Math.max(...rates.map((r) => r.outputPerMillion)),
  };
}

export interface ModelPricing {
  inputPerMillion: number;
  outputPerMillion: number;
}

/** Self-hosted Gemma: an estimate, there is no list price. */
const GEMMA_PRICING: ModelPricing = { inputPerMillion: 0.01, outputPerMillion: 0.02 };

/**
 * GPT-5.4 prompts over 272K tokens pay 2x input and 1.5x output for the whole
 * request.
 */
const GPT_5_4_LONG_PROMPT_PRICING: ModelPricing = { inputPerMillion: 5.0, outputPerMillion: 22.5 };

/** Gemini 3.1 Pro charges its higher rates once a prompt exceeds 200K tokens. */
const GEMINI_3_1_PRO_LONG_PROMPT_PRICING: ModelPricing = { inputPerMillion: 4.0, outputPerMillion: 18.0 };

/** Haiku 5.5 charges its higher rates once a prompt exceeds 100K tokens. */
function isLongHaikuPrompt(promptLength: number): boolean {
  return promptLength > 100_000;
}
const HAIKU_5_5_LONG_PROMPT_PRICING: ModelPricing = {
  inputPerMillion: 0.5,
  outputPerMillion: 2.5,
};

const MODEL_PRICING: Partial<Record<AiProvider, Record<string, ModelPricing>>> =
  {
    ANTHROPIC: {
      "claude-opus-4-5": { inputPerMillion: 15.0, outputPerMillion: 75.0 },
      "claude-sonnet-4-5": { inputPerMillion: 3.0, outputPerMillion: 15.0 },
      "claude-sonnet-4-6": { inputPerMillion: 3.0, outputPerMillion: 15.0 },
      "claude-opus-4-6": { inputPerMillion: 5.0, outputPerMillion: 25.0 },
      "claude-haiku-4-5": { inputPerMillion: 0.8, outputPerMillion: 4.0 },
      // Wave 2 tier doctrine (2026-07-05). Official prices per MTok:
      "claude-sonnet-5": { inputPerMillion: 2.0, outputPerMillion: 10.0 }, // standard price; the planned $3/$15 rise was cancelled
      "claude-opus-4-7": { inputPerMillion: 5.0, outputPerMillion: 25.0 },
      "claude-opus-4-8": { inputPerMillion: 5.0, outputPerMillion: 25.0 },
      "claude-haiku-4-5-20251001": { inputPerMillion: 1.0, outputPerMillion: 5.0 },
      // Claude 5.5 family — platform.claude.com/docs/en/about-claude/pricing (16/12/2026)
      "claude-fable-5-2": { inputPerMillion: 8.0, outputPerMillion: 40.0 },
      "claude-opus-5-5": { inputPerMillion: 4.0, outputPerMillion: 20.0 },
      "claude-sonnet-5-5": { inputPerMillion: 2.0, outputPerMillion: 10.0 },
      "claude-haiku-5-5": { inputPerMillion: 0.1, outputPerMillion: 0.5 }, // <=100K prompt
    },
    OPENAI: {
      "gpt-4o": { inputPerMillion: 2.5, outputPerMillion: 10.0 },
      "gpt-4o-mini": { inputPerMillion: 0.15, outputPerMillion: 0.6 },
      // developers.openai.com/api/docs/models/gpt-5.4 and .../gpt-5.4-mini
      // (17/12/2026). GPT-5.4 prompts over 272K tokens use the long rate.
      "gpt-5.4": { inputPerMillion: 2.5, outputPerMillion: 15.0 },
      "gpt-5.4-mini": { inputPerMillion: 0.75, outputPerMillion: 4.5 },
    },
    GOOGLE: {
      // ai.google.dev/gemini-api/docs/pricing (17/12/2026), Gemini 3.1 Pro
      // Preview, prompts up to 200K tokens; longer prompts use the long rate.
      "gemini-3.1-pro": { inputPerMillion: 2.0, outputPerMillion: 12.0 },
      // No plain "Gemini 3.1 Flash" text model is listed on the same page, so
      // no price could be verified: charged at the highest Google rate here
      // (Gemini 3.1 Pro, long prompt) so a budget check never under-counts.
      "gemini-3.1-flash": { inputPerMillion: 4.0, outputPerMillion: 18.0 },
      "gemini-1.5-pro": { inputPerMillion: 3.5, outputPerMillion: 10.5 },
      "gemini-1.5-flash": { inputPerMillion: 0.075, outputPerMillion: 0.3 },
      "gemini-2.0-flash": { inputPerMillion: 0.1, outputPerMillion: 0.4 },
    },
  };
