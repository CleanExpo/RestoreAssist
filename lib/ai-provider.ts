import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { GoogleGenerativeAI } from "@google/generative-ai";
import { prisma } from "./prisma";
import { tryClaudeModels } from "./anthropic-models";
import { getOrganizationOwner } from "./organization-credits";
import { createCachedSystemPrompt } from "./anthropic/features/prompt-cache";
import { listConfiguredAiConnections } from "./services/integrations/ai-connections";
import {
  getProviderCredentials,
  META_API_BASE_URL,
  META_DEFAULT_CHAT_MODEL,
  type AiProvider,
} from "./workspace/provider-connections";
import { firstText, firstTextBlock } from "@/lib/ai/first-text-block";

export type AIProvider = "anthropic" | "openai" | "gemini" | "openrouter" | "meta";

export interface AIIntegration {
  id: string;
  name: string;
  apiKey: string;
  provider: AIProvider;
  /**
   * OpenRouter model routing slug (e.g. "deepseek/deepseek-chat"). Only used by
   * the "openrouter" provider; ignored by the fixed-vendor providers, which use
   * their own models. A per-call `options.model` still wins over this.
   */
  model?: string;
}

/**
 * Authoritatively resolve the AI vendor from the API key's prefix.
 * The key itself decides which vendor will accept it, so this can never
 * misroute the way a free-text integration name can. Returns null for an
 * unrecognised format (callers fall back to a name hint as a last resort).
 *   Anthropic:  sk-ant-…
 *   OpenRouter: sk-or-… (checked before OpenAI — an OpenRouter key also starts
 *               with the generic `sk-` prefix, so order is load-bearing here)
 *   OpenAI:     sk-… / sk-proj-…
 *   Google (Gemini): AIza…
 *   Meta (Llama): LLM_…  (Meta Model API keys)
 */
export function providerForKey(
  apiKey: string | null | undefined,
): AIProvider | null {
  if (!apiKey) return null;
  const k = apiKey.trim();
  if (k.startsWith("sk-ant-")) return "anthropic";
  if (k.startsWith("sk-or-")) return "openrouter";
  if (k.startsWith("AIza")) return "gemini";
  if (k.startsWith("LLM_")) return "meta";
  if (k.startsWith("sk-")) return "openai";
  return null;
}

/**
 * Get the effective user ID for integrations
 * For Managers/Technicians, returns the Admin's ID
 * For Admins, returns their own ID
 */
export async function getEffectiveUserIdForIntegrations(
  userId: string,
): Promise<string> {
  const ownerId = await getOrganizationOwner(userId);
  return ownerId || userId;
}

/**
 * Get integrations for a user (using Admin's integrations for Managers/Technicians)
 */
export async function getIntegrationsForUser(
  userId: string,
  filters?: {
    status?: "CONNECTED" | "DISCONNECTED";
    nameContains?: string[];
  },
): Promise<any[]> {
  const effectiveUserId = await getEffectiveUserIdForIntegrations(userId);
  return getIntegrationsForEffectiveUserId(effectiveUserId, filters);
}

async function getIntegrationsForEffectiveUserId(
  effectiveUserId: string,
  filters?: { status?: "CONNECTED" | "DISCONNECTED"; nameContains?: string[] },
): Promise<any[]> {
  const whereClause: any = {
    userId: effectiveUserId,
    apiKey: { not: null },
  };

  if (filters?.status) {
    whereClause.status = filters.status;
  } else {
    whereClause.status = "CONNECTED";
  }

  if (filters?.nameContains && filters.nameContains.length > 0) {
    whereClause.OR = filters.nameContains.map((name) => ({
      name: { contains: name },
    }));
  }

  // RA-1376: bounded list query (CLAUDE.md rule 3). Only id/name/apiKey are
  // ever read by callers; never over-fetch sensitive columns (accessToken,
  // refreshToken, config).
  return await prisma.integration.findMany({
    where: whereClause,
    orderBy: {
      createdAt: "desc",
    },
    select: {
      id: true,
      name: true,
      apiKey: true,
    },
    take: 50,
  });
}

const CANONICAL_AI_PROVIDERS: Partial<
  Record<AiProvider, { provider: AIProvider; name: string }>
> = {
  ANTHROPIC: { provider: "anthropic", name: "Anthropic Claude" },
  OPENAI: { provider: "openai", name: "OpenAI GPT" },
  GOOGLE: { provider: "gemini", name: "Google Gemini" },
  OPENROUTER: { provider: "openrouter", name: "OpenRouter" },
  META: { provider: "meta", name: "Meta Llama" },
};

function metaErrorStatus(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null || !("status" in err)) {
    return undefined;
  }
  const status = Number((err as { status: unknown }).status);
  return Number.isFinite(status) && status > 0 ? status : undefined;
}

function legacyAiProvider(integration: {
  apiKey: string;
  name: string;
}): AIProvider {
  // Preserve key-authoritative legacy routing, with a name hint only for an
  // unrecognised key format. Canonical records never infer their typed vendor.
  const keyProvider = providerForKey(integration.apiKey);
  if (keyProvider) return keyProvider;
  const name = (integration.name || "").toLowerCase();
  if (name.includes("openrouter")) return "openrouter";
  if (name.includes("openai") || name.includes("gpt")) return "openai";
  if (name.includes("gemini") || name.includes("google")) return "gemini";
  return "anthropic";
}

/**
 * Get the latest connected AI integration (OpenAI, Anthropic, or Gemini)
 * For Managers/Technicians, uses the Admin's integrations
 * For Admins, uses their own integrations
 * Prefer configured canonical workspace credentials, then legacy records only
 * for providers without a configured canonical record. Disabled/failed/unreadable
 * canonical records must never resurrect the same provider's old legacy key.
 */
export async function getLatestAIIntegration(
  userId: string,
): Promise<AIIntegration | null> {
  const effectiveUserId = await getEffectiveUserIdForIntegrations(userId);
  const canonical = await listConfiguredAiConnections(effectiveUserId);
  const configuredProviders = new Set<AIProvider>();

  for (const connection of canonical.connections) {
    const mapping = CANONICAL_AI_PROVIDERS[connection.provider];
    if (mapping) configuredProviders.add(mapping.provider);
  }

  for (const connection of canonical.connections) {
    const mapping = CANONICAL_AI_PROVIDERS[connection.provider];
    if (!mapping || connection.status !== "ACTIVE" || !canonical.workspaceId) {
      continue;
    }
    const credentials = await getProviderCredentials(
      canonical.workspaceId,
      connection.provider,
    );
    if (!credentials) continue;
    const keyProvider = providerForKey(credentials.apiKey);
    if (keyProvider && keyProvider !== mapping.provider) continue;
    return {
      id: connection.id,
      name: mapping.name,
      apiKey: credentials.apiKey,
      provider: mapping.provider,
      ...(mapping.provider === "openrouter" && credentials.model
        ? { model: credentials.model }
        : {}),
    };
  }

  const integrations = await getIntegrationsForEffectiveUserId(effectiveUserId, {
    status: "CONNECTED",
    nameContains: [
      "Anthropic",
      "OpenAI",
      "Gemini",
      "Claude",
      "GPT",
      "OpenRouter",
    ],
  });

  const integration = integrations.find(
    (row) => !configuredProviders.has(legacyAiProvider(row)),
  );
  return integration
    ? {
        id: integration.id,
        name: integration.name,
        apiKey: integration.apiKey!,
        provider: legacyAiProvider(integration),
      }
    : null;
}

/**
 * Pure key-precedence resolver (RA-6799 follow-up). A user-supplied (BYOK)
 * Anthropic key wins; otherwise free/trial users fall back to the platform key
 * from the secure ANTHROPIC_API_KEY env var. Throws only when neither exists.
 * Key prefix is authoritative — a non-Anthropic key is refused either way.
 */
export function selectAnthropicApiKey(
  integrationKey: string | null | undefined,
  envKey: string | null | undefined,
): string {
  if (integrationKey) {
    const p = providerForKey(integrationKey);
    if (p && p !== "anthropic") {
      throw new Error(
        "The configured Anthropic integration holds a non-Anthropic API key; refusing to use it. Re-add your Anthropic key in Settings → Integrations.",
      );
    }
    return integrationKey;
  }

  const env = envKey?.trim();
  if (env) {
    const p = providerForKey(env);
    if (p && p !== "anthropic") {
      throw new Error(
        "ANTHROPIC_API_KEY is set but does not look like an Anthropic key; refusing to use it.",
      );
    }
    return env;
  }

  throw new Error(
    "No Anthropic API key available. Add your Anthropic key in Settings → Integrations.",
  );
}

/** Canonical credentials are authoritative; only absent records allow fallback. */
export async function getAnthropicApiKey(userId: string): Promise<string> {
  const effectiveUserId = await getEffectiveUserIdForIntegrations(userId);
  const canonical = await listConfiguredAiConnections(effectiveUserId);
  const connection = canonical.connections.find(
    (row) => row.provider === "ANTHROPIC",
  );
  if (connection) {
    const credentials =
      connection.status === "ACTIVE" && canonical.workspaceId
        ? await getProviderCredentials(canonical.workspaceId, "ANTHROPIC")
        : null;
    const keyProvider = providerForKey(credentials?.apiKey);
    if (!credentials || (keyProvider && keyProvider !== "anthropic")) {
      throw new Error(
        "The configured Anthropic connection is unavailable. Review it in Settings → Integrations before retrying.",
      );
    }
    return credentials.apiKey;
  }

  const integrations = await getIntegrationsForEffectiveUserId(effectiveUserId, {
    status: "CONNECTED",
    nameContains: ["Anthropic", "Claude"],
  });

  const integration = integrations.find(
    (i) =>
      i.name === "Anthropic Claude" ||
      i.name === "Anthropic API" ||
      i.name.toLowerCase().includes("anthropic"),
  );

  // RA-8908: the business's own integration key or nothing. There is no
  // platform environment fallback.
  return selectAnthropicApiKey(integration?.apiKey, null);
}

/**
 * Call the appropriate AI provider based on integration type
 */
export async function callAIProvider(
  integration: AIIntegration,
  options: {
    system?: string;
    prompt: string;
    maxTokens?: number;
    temperature?: number;
    /**
     * OpenRouter model slug (e.g. "deepseek/deepseek-chat"). Only consulted by
     * the "openrouter" branch; the fixed-vendor branches use their own models.
     */
    model?: string;
  },
): Promise<string> {
  const { system, prompt, maxTokens = 16000, temperature = 0.7 } = options;

  // Defence in depth: never send a key to a vendor it does not belong to.
  // If the key's prefix contradicts its configured provider, fail closed
  // rather than leak the key to the wrong vendor's endpoint.
  const keyProvider = providerForKey(integration.apiKey);
  if (keyProvider && keyProvider !== integration.provider) {
    throw new Error(
      `API key format (${keyProvider}) does not match its configured provider (${integration.provider}); refusing to send the key to the wrong vendor.`,
    );
  }

  switch (integration.provider) {
    case "anthropic": {
      const anthropic = new Anthropic({
        apiKey: integration.apiKey,
      });

      const messages: any[] = [
        {
          role: "user",
          content: prompt,
        },
      ];

      // Use tryClaudeModels for automatic fallback to working models
      // Use prompt caching for cost optimization (90% savings on cache hits)
      const response = await tryClaudeModels(
        anthropic,
        {
          system: system ? [createCachedSystemPrompt(system)] : undefined,
          messages,
          max_tokens: maxTokens,
        },
        undefined, // use default models
        {
          agentName: "AIProvider",
          enableCacheMetrics: true,
        },
      );

      if (
        response.content &&
        response.content.length > 0 &&
        firstTextBlock(response)?.type === "text"
      ) {
        return firstText(response);
      }

      throw new Error("Unexpected response format from Anthropic");
    }

    case "openai": {
      const openai = new OpenAI({
        apiKey: integration.apiKey,
      });

      const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [];

      if (system) {
        messages.push({
          role: "system",
          content: system,
        });
      }

      messages.push({
        role: "user",
        content: prompt,
      });

      // Keep the existing 4096 completion-token cap for the OpenAI branch.
      // gpt-5.4-mini replaces the GPT-4 Turbo preview OpenAI shut down on
      // 26/03/2026; it matches the BYOK dispatch fallback model.
      const openaiMaxTokens = Math.min(maxTokens, 4096);

      const response = await openai.chat.completions.create({
        model: "gpt-5.4-mini",
        messages,
        max_tokens: openaiMaxTokens,
        temperature,
      });

      const content = response.choices[0]?.message?.content;
      if (!content) {
        throw new Error("No content in OpenAI response");
      }

      return content;
    }

    case "openrouter": {
      // OpenRouter exposes an OpenAI-compatible Chat Completions API, so we
      // reuse the OpenAI SDK with its base URL. The model is a routing slug
      // (namespace/model) resolved by precedence: per-call option → the
      // workspace's stored default → env → a stable fallback. Attribution
      // headers are optional per OpenRouter's docs.
      const model =
        options.model ||
        integration.model ||
        process.env.OPENROUTER_MODEL ||
        "deepseek/deepseek-chat";

      const referer = process.env.OPENROUTER_SITE_URL;
      const openrouter = new OpenAI({
        apiKey: integration.apiKey,
        baseURL: "https://openrouter.ai/api/v1",
        defaultHeaders: {
          "X-Title": "RestoreAssist",
          ...(referer ? { "HTTP-Referer": referer } : {}),
        },
      });

      const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [];

      if (system) {
        messages.push({ role: "system", content: system });
      }
      messages.push({ role: "user", content: prompt });

      // Pass maxTokens through unchanged — per-model output caps vary across
      // OpenRouter, and the caller owns the value (default 16 000).
      const response = await openrouter.chat.completions.create({
        model,
        messages,
        max_tokens: maxTokens,
        temperature,
      });

      const content = response.choices[0]?.message?.content;
      if (!content) {
        throw new Error("No content in OpenRouter response");
      }

      return content;
    }

    case "meta": {
      // Meta Model API is OpenAI-compatible Chat Completions. META_API_BASE_URL
      // is the base the Meta docs published on 2026-11-05 (api.meta.ai/v1),
      // and META_DEFAULT_CHAT_MODEL is the current standard-mode chat model.
      // Never rethrow the SDK error: its message/stack can echo the BYOK key
      // and reportError / console.error would then write it to logs.
      try {
        const meta = new OpenAI({
          apiKey: integration.apiKey,
          baseURL: META_API_BASE_URL,
        });

        const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [];
        if (system) {
          messages.push({ role: "system", content: system });
        }
        messages.push({ role: "user", content: prompt });

        const response = await meta.chat.completions.create({
          model: META_DEFAULT_CHAT_MODEL,
          messages,
          max_tokens: maxTokens,
          temperature,
        });

        const content = response.choices[0]?.message?.content;
        if (!content) {
          throw new Error("No content in Meta response");
        }

        return content;
      } catch (err) {
        if (
          err instanceof Error &&
          err.message === "No content in Meta response"
        ) {
          throw err;
        }
        const status = metaErrorStatus(err);
        throw new Error(
          status
            ? `Meta API request failed (${status})`
            : "Meta API request failed",
        );
      }
    }

    case "gemini": {
      const genAI = new GoogleGenerativeAI(integration.apiKey);
      const model = genAI.getGenerativeModel({ model: "gemini-3.8-flash" });

      let fullPrompt = prompt;
      if (system) {
        fullPrompt = `${system}\n\n${prompt}`;
      }

      const result = await model.generateContent(fullPrompt);
      const response = await result.response;
      const text = response.text();

      if (!text) {
        throw new Error("No content in Gemini response");
      }

      return text;
    }

    default:
      throw new Error(`Unsupported AI provider: ${integration.provider}`);
  }
}
