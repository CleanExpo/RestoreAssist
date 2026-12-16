/**
 * RA-6921 (P0) — the single entry point for a workspace's own AI key.
 *
 * RA-8908: this returns the business's own encrypted ProviderConnection key and
 * nothing else, trials included. It never returns a platform key.
 *
 * Route handlers must call `resolveWorkspaceAiKey` and catch
 * `NoWorkspaceKeyError` to return a 402 PAYMENT_REQUIRED.
 */

import {
  getWorkspaceForUser,
  getProviderApiKey,
  getProviderCredentials,
  type AiProvider,
} from "@/lib/workspace/provider-connections";
import { reportGenByokRequiredBody } from "@/lib/signup-pricing-honesty";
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
 * RA-8001: which key the caller got. This resolver only ever answers "byok"
 * (RA-8908). Callers that must never spend a platform key still check
 * `source !== "byok"`, so a result without a source fails closed. Never
 * persisted.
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

export class NoWorkspaceKeyError extends Error {
  constructor(public readonly provider: AiProvider) {
    super(reportGenByokRequiredBody(provider));
    this.name = "NoWorkspaceKeyError";
  }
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
  /**
   * The workspace whose Voice add-on admitted the call (requireAddon's
   * workspaceId). Given, the key comes from that same workspace, so one
   * workspace's add-on can never spend another's ElevenLabs account.
   */
  entitledWorkspaceId?: string,
): Promise<ResolvedWorkspaceElevenLabsKey> {
  const workspace = entitledWorkspaceId ? { id: entitledWorkspaceId } : await getWorkspaceForUser(userId);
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
