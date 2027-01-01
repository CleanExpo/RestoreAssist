// Live Teacher on the workspace's own OpenRouter key and chosen model (BYOK).
//
// Founder ruling 17/12/2026: RestoreAssist is bring-your-own-key. A workspace
// that has an OpenRouter key and no Anthropic key must still get Margot, on
// the model it picked in AI key settings. Same system prompt, same tools, same
// guards as the Anthropic path: every tool call goes through
// executeTurnToolCall, so the read-only, confirm-before-write, idempotency and
// tenancy rules are identical.

import OpenAI from "openai";
import { prisma } from "@/lib/prisma";
import { TOOL_DEFINITIONS } from "./tools";
import {
  MAX_TOOL_ITERATIONS,
  SYSTEM_PROMPT,
  buildMessages,
  deriveConfidence,
  enabledToolNames,
  executeTurnToolCall,
  extractClauseRefs,
  type ClaudeCloudInput,
  type ClaudeCloudResult,
} from "./claude-cloud";

const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

/**
 * Fallback when the workspace saved an OpenRouter key without picking a model.
 * Matches the report pipeline's fallback in lib/ai-provider.ts.
 */
export const LIVE_TEACHER_OPENROUTER_DEFAULT_MODEL = "deepseek/deepseek-chat";

export type OpenRouterCloudInput = ClaudeCloudInput & {
  /** The workspace's chosen OpenRouter model slug, e.g. "google/gemini-live-1". */
  model?: string;
};

type ChatMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam;

function openAiTools(
  readOnlyTools: boolean,
): OpenAI.Chat.Completions.ChatCompletionTool[] {
  const names = enabledToolNames(readOnlyTools);
  return TOOL_DEFINITIONS.filter((d) => names.includes(d.name)).map((d) => ({
    type: "function" as const,
    function: {
      name: d.name,
      description: d.description,
      parameters: d.input_schema as unknown as Record<string, unknown>,
    },
  }));
}

function parseArgs(raw: string | undefined): unknown {
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

/**
 * Gemini's OpenAI-compatible endpoint. The client's own Gemini API key (the
 * same key Google AI Studio and Antigravity use) works here directly, with no
 * OpenRouter in between. Founder ruling 17/12/2026.
 */
const GEMINI_OPENAI_BASE_URL =
  "https://generativelanguage.googleapis.com/v1beta/openai/";

/** Fallback when a Gemini key was saved without a model; Google's own example model. */
export const LIVE_TEACHER_GEMINI_DEFAULT_MODEL = "gemini-3.8-flash";

interface CompatibleEndpoint {
  baseURL: string;
  defaultModel: string;
  /** Short tag for logs and the session's modelUsedCloud, e.g. "openrouter". */
  tag: string;
  headers?: Record<string, string>;
}

const OPENROUTER_ENDPOINT: CompatibleEndpoint = {
  baseURL: OPENROUTER_BASE_URL,
  defaultModel: LIVE_TEACHER_OPENROUTER_DEFAULT_MODEL,
  tag: "openrouter",
  headers: { "X-Title": "RestoreAssist" },
};

const GEMINI_ENDPOINT: CompatibleEndpoint = {
  baseURL: GEMINI_OPENAI_BASE_URL,
  defaultModel: LIVE_TEACHER_GEMINI_DEFAULT_MODEL,
  tag: "gemini",
};

/** Live Teacher on the workspace's own OpenRouter key. */
export function invokeOpenRouterCloud(
  input: OpenRouterCloudInput,
): Promise<ClaudeCloudResult> {
  return invokeCompatibleCloud(input, OPENROUTER_ENDPOINT);
}

/** Live Teacher on the workspace's own Gemini API key, direct to Google. */
export function invokeGeminiCloud(
  input: OpenRouterCloudInput,
): Promise<ClaudeCloudResult> {
  return invokeCompatibleCloud(input, GEMINI_ENDPOINT);
}

async function invokeCompatibleCloud(
  input: OpenRouterCloudInput,
  endpoint: CompatibleEndpoint,
): Promise<ClaudeCloudResult> {
  const model = input.model?.trim() || endpoint.defaultModel;
  const client = new OpenAI({
    apiKey: input.apiKey,
    baseURL: endpoint.baseURL,
    ...(endpoint.headers ? { defaultHeaders: endpoint.headers } : {}),
  });

  const messages: ChatMessage[] = [
    { role: "system", content: SYSTEM_PROMPT },
    ...buildMessages(input.history, input.userUtterance, input.context).map(
      (m) => ({ role: m.role, content: m.content as string }) as ChatMessage,
    ),
  ];

  const readOnly = input.readOnlyTools ?? false;
  const turnToolNames = enabledToolNames(readOnly);
  const tools = openAiTools(readOnly);
  const executedToolCalls: ClaudeCloudResult["toolCalls"] = [];
  const executedSignatures = new Map<string, string>();
  let content = "";
  let inputTokens = 0;
  let outputTokens = 0;

  try {
    for (let iteration = 0; iteration < MAX_TOOL_ITERATIONS; iteration++) {
      const response = await client.chat.completions.create({
        model,
        max_tokens: 512,
        messages,
        ...(tools.length > 0 ? { tools } : {}),
      });

      inputTokens += response.usage?.prompt_tokens ?? 0;
      outputTokens += response.usage?.completion_tokens ?? 0;

      const message = response.choices[0]?.message;
      if (message?.content) content = message.content;

      const toolCalls = (message?.tool_calls ?? []).filter(
        (c): c is OpenAI.Chat.Completions.ChatCompletionMessageFunctionToolCall =>
          c.type === "function",
      );
      if (toolCalls.length === 0) break;

      messages.push({
        role: "assistant",
        content: message?.content ?? null,
        tool_calls: toolCalls,
      });

      for (const call of toolCalls) {
        const outcome = await executeTurnToolCall({
          name: call.function.name,
          id: call.id,
          rawArgs: parseArgs(call.function.arguments),
          context: input.context,
          turnToolNames,
          executedSignatures,
          executedToolCalls,
        });
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: outcome.content,
        });
      }
    }
  } catch (err) {
    console.error(`[live-teacher/${endpoint.tag}] model API error:`, err);
    if (!content && executedToolCalls.length === 0) {
      // Same alertable marker as the Anthropic path (RA-7060); never log the key.
      console.error("[live-teacher] turn fallback (model call failed)", {
        sessionId: input.sessionId,
        model,
        errorName: err instanceof Error ? err.name : "UnknownError",
        errorMessage: err instanceof Error ? err.message : String(err),
      });
      return {
        content: "I'm having trouble connecting — please try again",
        clauseRefs: [],
        confidence: 0,
        toolCalls: [],
        inputTokens: 0,
        outputTokens: 0,
        costAudCents: 0,
      };
    }
  }

  const clauseRefs = extractClauseRefs(content);
  const confidence = deriveConfidence(content, clauseRefs);

  // Cost is billed by the provider to the workspace's own key and varies by the
  // model they picked, so no platform price table applies. Tokens are tallied;
  // cost is recorded as 0 rather than a guessed figure.
  try {
    await prisma.liveTeacherSession.updateMany({
      where: { id: input.sessionId },
      data: {
        modelUsedCloud: `${endpoint.tag}:${model}`,
        totalInputTokens: { increment: inputTokens },
        totalOutputTokens: { increment: outputTokens },
      },
    });
  } catch (err: unknown) {
    console.error(`[live-teacher/${endpoint.tag}] Failed to update session tally:`, err);
  }

  return {
    content,
    clauseRefs,
    confidence,
    toolCalls: executedToolCalls,
    inputTokens,
    outputTokens,
    costAudCents: 0,
  };
}
