/**
 * RA-6801 / RA-8908 — funded trials and the platform's own AI keys.
 *
 * A TRIAL account with remaining report credits makes AI reports on its own AI
 * key only (founder ruling of 05/12: own key only). `resolveWorkspaceAiKey`
 * returns the business's own key or throws, and nothing in this module hands a
 * platform key to a customer request. Basic reports use no AI and need no key.
 *
 * This module is the single owner of "is this a funded trial?" — gates
 * (onboarding, check-credits, setup byok_keys) call here and do not re-derive
 * it — and of the platform keys that RestoreAssist's own work uses.
 */

import { getEffectiveSubscription, getOrganizationOwner } from "@/lib/organization-credits";
import { hasActiveOperatingProviderConnection } from "@/lib/workspace/provider-connections";
import type { ProviderConnectionStatus } from "@/lib/workspace/provider-connections";
import { listConfiguredAiConnections } from "@/lib/services/integrations/ai-connections";

export interface FundedTrialAccountInput {
  subscriptionStatus: string | null | undefined;
  creditsRemaining: number | null | undefined;
  trialEndsAt: Date | string | null | undefined;
  now?: Date;
}

export interface FundedTrialCoverage {
  fundedTrial: boolean;
  /** Status of the business's own Anthropic connection, when one is configured. */
  anthropicStatus?: ProviderConnectionStatus;
}

/**
 * Account shape only — no credential. A funded trial is not blocked from
 * finishing setup for want of a key: it can add one later.
 */
export function isFundedTrialAccount(input: FundedTrialAccountInput): boolean {
  if (input.subscriptionStatus !== "TRIAL") return false;
  if ((input.creditsRemaining ?? 0) < 1) return false;

  if (input.trialEndsAt) {
    const endsAt = new Date(input.trialEndsAt);
    if (!Number.isNaN(endsAt.getTime())) {
      const now = input.now ?? new Date();
      if (endsAt.getTime() <= now.getTime()) return false;
    }
  }

  return true;
}

/**
 * Whether this user (or their org owner) is on a funded trial, and how its own
 * Anthropic connection stands. Presence metadata only: no decryption,
 * provisioning or provider probe.
 */
export async function describeFundedTrial(
  userId: string,
): Promise<FundedTrialCoverage> {
  const ownerId = (await getOrganizationOwner(userId)) || userId;
  const sub = await getEffectiveSubscription(ownerId);
  if (
    !sub ||
    !isFundedTrialAccount({
      subscriptionStatus: sub.subscriptionStatus,
      creditsRemaining: sub.creditsRemaining,
      trialEndsAt: sub.trialEndsAt,
    })
  ) {
    return { fundedTrial: false };
  }

  const canonical = await listConfiguredAiConnections(ownerId);
  const anthropic = canonical.connections.find(
    (connection) => connection.provider === "ANTHROPIC",
  );
  return {
    fundedTrial: true,
    ...(anthropic ? { anthropicStatus: anthropic.status } : {}),
  };
}

/**
 * Gate used by check-credits / Make a Report: only the business's own operating
 * connection counts, trials included.
 */
export async function hasReportGenerationCredential(
  userId: string,
): Promise<boolean> {
  const ownerId = (await getOrganizationOwner(userId)) || userId;
  return hasActiveOperatingProviderConnection(ownerId);
}

function readPlatformAnthropicKey(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const key = env.ANTHROPIC_API_KEY?.trim();
  if (!key) return null;
  if (!key.startsWith("sk-ant-")) return null;
  return key;
}

/** True when `apiKey` is the platform's own Anthropic key. */
export function isPlatformTrialKey(apiKey: string): boolean {
  return apiKey === readPlatformAnthropicKey();
}

/**
 * The platform's OpenAI key for standards embeddings in RestoreAssist's own
 * work: platform support tools and scheduled ingestion. Never for a customer
 * request.
 */
export function platformStaffEmbeddingKey(): string | null {
  return process.env.OPENAI_API_KEY?.trim() || null;
}
