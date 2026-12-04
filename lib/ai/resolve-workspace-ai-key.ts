/**
 * RA-6921 (P0) — the single entry point for a workspace's own AI key.
 *
 * RA-8908: this returns the business's own encrypted ProviderConnection key and
 * nothing else. The platform key (D-022, funded trials) is never returned here;
 * the few report actions allowed to spend it call `takeReportAiKey` in
 * `lib/ai/report-ai-key.ts`.
 *
 * Route handlers must call `resolveWorkspaceAiKey` and catch
 * `NoWorkspaceKeyError` to return a 402 PAYMENT_REQUIRED.
 *
 * RA-7600: report generation copy must distinguish a platform-key miss (ops
 * fail; the funded trial should have been covered) from a BYOK-required miss
 * (paid / expired / zero-credit). Same fail-closed throw; different message.
 */

import {
  getWorkspaceForUser,
  getProviderApiKey,
  getProviderCredentials,
  type AiProvider,
} from "@/lib/workspace/provider-connections";
import { describePlatformTrialCoverage } from "@/lib/ai/platform-trial-credential";
import {
  REPORT_GEN_PLATFORM_NOT_READY_BODY,
  reportGenByokRequiredBody,
} from "@/lib/signup-pricing-honesty";
import { getOrganizationOwner } from "@/lib/organization-credits";
import { listConfiguredAiConnections } from "@/lib/services/integrations/ai-connections";
import { providerForKey, type AIProvider } from "@/lib/ai-provider";

const KEY_PROVIDER_TO_CONNECTION: Record<AIProvider, AiProvider> = {
  anthropic: "ANTHROPIC",
  openai: "OPENAI",
  gemini: "GOOGLE",
  openrouter: "OPENROUTER",
  meta: "META",
};

/**
 * RA-8001: which key the caller got. "platform" is the D-022 funded-trial
 * key, which only `takeReportAiKey` hands out (RA-8908); callers that must
 * never spend it check `source !== "byok"`, so a result without a source
 * fails closed. Never persisted.
 */
export type WorkspaceAiKeySource = "byok" | "platform";

export interface ResolvedWorkspaceAiKey {
  workspaceId: string;
  apiKey: string;
  source: WorkspaceAiKeySource;
}

export interface ResolvedWorkspaceElevenLabsKey {
  workspaceId: string;
  apiKey: string;
  /** The workspace's default ElevenLabs Voice ID, if one was configured. */
  voiceId?: string;
}

/** Why resolveWorkspaceAiKey failed — copy, not a second fallback. */
export type NoWorkspaceKeyReason = "BYOK_REQUIRED" | "PLATFORM_NOT_READY";

export class NoWorkspaceKeyError extends Error {
  constructor(
    public readonly provider: AiProvider,
    public readonly reason: NoWorkspaceKeyReason = "BYOK_REQUIRED",
  ) {
    super(
      reason === "PLATFORM_NOT_READY"
        ? REPORT_GEN_PLATFORM_NOT_READY_BODY
        : reportGenByokRequiredBody(provider),
    );
    this.name = "NoWorkspaceKeyError";
  }
}

/**
 * Credential miss on a report action the platform covers. A funded trial whose
 * platform key is absent is an ops fail — never rewrite that as "add your own
 * key" (RA-7600).
 */
export async function noWorkspaceKeyErrorForUser(
  userId: string,
  provider: AiProvider,
): Promise<NoWorkspaceKeyError> {
  const coverage = await describePlatformTrialCoverage(userId);
  if (coverage.fundedTrial && !coverage.platformKeyPresent) {
    return new NoWorkspaceKeyError(provider, "PLATFORM_NOT_READY");
  }
  return new NoWorkspaceKeyError(provider, "BYOK_REQUIRED");
}

/**
 * RA-7601 — client copy when report-gen cannot obtain a working key for a
 * reason other than `NoWorkspaceKeyError` (decrypt / store failure). Uses
 * the same two SSOT bodies as the 402 path. A funded trial is the D-022
 * audience: the platform should cover, so never rewrite as "add a key".
 */
export async function reportGenUnexpectedKeyFailureCopy(
  userId: string,
  provider: AiProvider,
): Promise<string> {
  const coverage = await describePlatformTrialCoverage(userId);
  if (coverage.fundedTrial) {
    return REPORT_GEN_PLATFORM_NOT_READY_BODY;
  }
  return reportGenByokRequiredBody(provider);
}

/**
 * Resolve the calling user's workspace-owned BYOK key for the given provider.
 * Throws NoWorkspaceKeyError when there is none, or the configured one is
 * disabled, failed or unreadable. Callers must not add a fallback.
 */
export async function resolveWorkspaceAiKey(
  userId: string,
  provider: AiProvider,
): Promise<ResolvedWorkspaceAiKey> {
  const ownerId = (await getOrganizationOwner(userId)) || userId;
  const canonical = await listConfiguredAiConnections(ownerId);
  const connection = canonical.connections.find((row) => row.provider === provider);
  if (connection) {
    if (connection.status !== "ACTIVE" || !canonical.workspaceId) {
      throw new NoWorkspaceKeyError(provider);
    }
    // The credential helper rechecks status, including a disconnect that
    // happened after the metadata read. A null result cannot enable fallback.
    const apiKey = await getProviderApiKey(canonical.workspaceId, provider);
    const keyProvider = providerForKey(apiKey);
    if (!apiKey || (keyProvider && KEY_PROVIDER_TO_CONNECTION[keyProvider] !== provider)) {
      throw new NoWorkspaceKeyError(provider);
    }
    return { workspaceId: canonical.workspaceId, apiKey, source: "byok" };
  }

  throw new NoWorkspaceKeyError(provider);
}

/**
 * ElevenLabs BYOK resolver (RA-6920 / RA-6998). ElevenLabs voice/SFX runs on
 * the calling workspace's OWN ElevenLabs key — never the platform key — so the
 * founder's zero-platform-cost model holds for audio the same way it does for
 * Anthropic/OpenAI. Returns the key plus the workspace's optional default Voice
 * ID; throws `NoWorkspaceKeyError` (mapped to a 402 by callers) when the
 * workspace has no ACTIVE ElevenLabs key — callers must not fall back to a
 * platform env key.
 */
export async function resolveWorkspaceElevenLabsKey(
  userId: string,
): Promise<ResolvedWorkspaceElevenLabsKey> {
  const workspace = await getWorkspaceForUser(userId);
  if (!workspace) {
    throw new NoWorkspaceKeyError("ELEVENLABS");
  }

  const credentials = await getProviderCredentials(workspace.id, "ELEVENLABS");
  if (!credentials) {
    throw new NoWorkspaceKeyError("ELEVENLABS");
  }

  return {
    workspaceId: workspace.id,
    apiKey: credentials.apiKey,
    voiceId: credentials.voiceId,
  };
}
