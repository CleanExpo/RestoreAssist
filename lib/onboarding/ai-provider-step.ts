/**
 * Canonical `ai_provider` onboarding step. The status route and its tests
 * share this builder so "is BYOK required?" cannot drift from the copy.
 */

import { formatDate } from "@/lib/locale/format";
import type { OnboardingApiStep } from "@/lib/onboarding/steps";
import type { ProviderConnectionStatus } from "@/lib/workspace/provider-connections";
import {
  PAID_AI_KEY_REQUIRED_BODY,
  REJECTED_AI_KEY_BODY,
  TRIAL_AI_KEY_BODY,
  TRIAL_AI_KEY_TITLE,
} from "@/lib/signup-pricing-honesty";

export const AI_PROVIDER_ROUTE = "/dashboard/settings/ai-providers";
export const AI_PROVIDER_QUERY_PARAM = "provider";

const PROVIDER_LABELS: Record<string, string> = {
  ANTHROPIC: "Anthropic",
  OPENAI: "OpenAI",
  GOOGLE: "Google",
  OPENROUTER: "OpenRouter",
  META: "Meta",
};

const SETTINGS_PROVIDERS = [
  "ANTHROPIC",
  "OPENAI",
  "GOOGLE",
  "GEMMA",
  "OPENROUTER",
  "META",
] as const;

export function labelForAiProvider(provider: string): string {
  return PROVIDER_LABELS[provider] ?? provider;
}

/** Settings path that lands on a specific provider row, open. */
export function aiProviderSettingsHref(provider?: string): string {
  if (!provider) return AI_PROVIDER_ROUTE;
  return `${AI_PROVIDER_ROUTE}?${AI_PROVIDER_QUERY_PARAM}=${encodeURIComponent(provider)}`;
}

/** Read `?provider=` from the AI-providers settings URL. */
export function parseAiProviderQueryParam(
  value: string | null | undefined,
): (typeof SETTINGS_PROVIDERS)[number] | null {
  if (!value) return null;
  const normalised = value.trim().toUpperCase();
  return SETTINGS_PROVIDERS.find((id) => id === normalised) ?? null;
}

export function buildAiProviderOnboardingStep(input: {
  hasByokKey: boolean;
  /** In-date TRIAL with credits: setup may finish without a key. */
  fundedTrial?: boolean;
  /** Status of a funded trial's own Anthropic connection, when configured. */
  anthropicStatus?: ProviderConnectionStatus;
  rejectedKey?: { provider: string; rejectedAt: Date } | null;
}): OnboardingApiStep {
  const { hasByokKey, fundedTrial, rejectedKey, anthropicStatus } = input;

  if (hasByokKey) {
    return {
      completed: true,
      required: false,
      title: "AI provider key configured",
      description:
        "An AI provider key is configured. Its current validity has not been checked here.",
      route: AI_PROVIDER_ROUTE,
    };
  }

  if (fundedTrial && anthropicStatus) {
    const description = anthropicStatus === "DISABLED"
      ? "Your Anthropic connection is disabled. Review it before generating AI reports."
      : anthropicStatus === "FAILED"
        ? "Your Anthropic connection failed validation. Review it before generating AI reports."
        : "An Anthropic connection is configured. Review it before generating AI reports.";
    return {
      completed: false,
      required: false,
      title: "Review your Anthropic connection",
      description,
      route: aiProviderSettingsHref("ANTHROPIC"),
    };
  }

  // RA-7428: a stored key that failed validation is not "missing". Say it
  // was rejected, with the date, and send the user to replace it.
  if (rejectedKey) {
    const label = labelForAiProvider(rejectedKey.provider);
    const rejectedOn = formatDate(rejectedKey.rejectedAt, "AU");
    return {
      completed: false,
      required: !fundedTrial,
      title: `Your ${label} key was rejected on ${rejectedOn}`,
      description: REJECTED_AI_KEY_BODY,
      route: aiProviderSettingsHref(rejectedKey.provider),
      rejectedKey: {
        provider: rejectedKey.provider,
        rejectedAt: rejectedKey.rejectedAt.toISOString(),
      },
    };
  }

  // RA-8908: a trial makes AI reports on its own key only. Say so without
  // holding up setup: Basic reports need no key.
  if (fundedTrial) {
    return {
      completed: false,
      required: false,
      title: TRIAL_AI_KEY_TITLE,
      description: TRIAL_AI_KEY_BODY,
      route: AI_PROVIDER_ROUTE,
    };
  }

  return {
    completed: false,
    required: true,
    title: "Add your Anthropic or OpenAI API key",
    description: PAID_AI_KEY_REQUIRED_BODY,
    route: AI_PROVIDER_ROUTE,
  };
}
