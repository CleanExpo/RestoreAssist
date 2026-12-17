/**
 * Answer an owner's or admin's question from the facts the tools gathered.
 *
 * The model sees only those facts and the question. It cannot call a tool,
 * so it cannot widen its own scope, and every number it can quote came from
 * a tenancy-scoped query. It runs on the business's own AI key
 * (resolveWorkspaceRouterConfig → workspaceByokDispatch: the existing BYOK
 * path, no new AI client); the cost lands on that key.
 *
 * With no key, the facts still go back to the caller: the checklist and the
 * CRM figures need no AI to be useful.
 */

import {
  resolveWorkspaceRouterConfig,
  workspaceByokDispatch,
} from "@/lib/ai/workspace-byok-dispatch";
import {
  NoWorkspaceKeyError,
  resolveWorkspaceAiKey,
} from "@/lib/ai/resolve-workspace-ai-key";
import { createMargotModelWithKey, resolveMargotModelId } from "@/lib/ai/openrouter";
import { generateText } from "ai";
import { listConfiguredAiConnections } from "@/lib/services/integrations/ai-connections";
import { getOrganizationOwner } from "@/lib/organization-credits";
import { gatherOfficeFacts } from "./dispatch";
import type { OfficeAgent, OfficeToolContext, OfficeToolResult } from "./types";

export const MAX_QUESTION_CHARS = 500;

const ROLE: Record<OfficeAgent, string> = {
  admin:
    "You are the RestoreAssist admin assistant. You help the person who set up this business account finish and maintain its setup: business profile, branding, pricing, AI key, accounting connection, card payments, subscription and team seats.",
  owner:
    "You are the RestoreAssist business owner assistant. You give the owner a straight account of the business from its own records: open jobs, stalled jobs, quotes awaiting approval, unpaid and overdue invoices, payment reminders, reports needing follow-up, finished reports not yet sent, missing signed authority forms, Xero sync and money received.",
};

export function buildOfficeSystemPrompt(agent: OfficeAgent): string {
  return [
    ROLE[agent],
    "Answer only from the FACTS provided. If the facts do not cover the question, say so plainly and name what is not recorded (the 'gaps' entries list these).",
    "Never invent a number, name, date or status. Quote counts and amounts exactly as given, with their currency.",
    "Plain professional Australian English. Lead with the answer in one sentence, then at most five short points. Where an item has an 'href', name the page so the person knows where to fix it.",
    "You cannot change anything. If asked to act, say what the person should do and where.",
  ].join("\n");
}

export function buildOfficeUserPrompt(
  question: string,
  results: OfficeToolResult[],
  failed: string[],
): string {
  return [
    `QUESTION: ${question}`,
    `FACTS (JSON): ${JSON.stringify(results)}`,
    failed.length > 0
      ? `UNAVAILABLE right now (do not guess these): ${failed.join(", ")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export type OfficeAnswer =
  | {
      answered: true;
      answer: string;
      model: string;
      facts: OfficeToolResult[];
      unavailable: string[];
    }
  | {
      answered: false;
      reason: "no_ai_key";
      facts: OfficeToolResult[];
      unavailable: string[];
    };

export async function answerOfficeQuestion(
  agent: OfficeAgent,
  question: string,
  ctx: OfficeToolContext,
): Promise<OfficeAnswer> {
  const { results, failed } = await gatherOfficeFacts(agent, ctx);

  const ownerId = (await getOrganizationOwner(ctx.userId)) || ctx.userId;
  const { workspaceId } = await listConfiguredAiConnections(ownerId);
  const config = workspaceId
    ? await resolveWorkspaceRouterConfig(workspaceId)
    : null;
  if (!workspaceId || !config) {
    // OpenRouter-only businesses: the router path above covers Anthropic,
    // OpenAI and Gemini only. Same fallback order as Margot.
    const openRouterKey = await resolveOwnOpenRouterKey(ctx.userId);
    if (!openRouterKey) {
      return { answered: false, reason: "no_ai_key", facts: results, unavailable: failed };
    }
    const modelId = resolveMargotModelId();
    const { text } = await generateText({
      model: createMargotModelWithKey(openRouterKey, modelId),
      system: buildOfficeSystemPrompt(agent),
      prompt: buildOfficeUserPrompt(question, results, failed),
      temperature: 0.2,
      maxOutputTokens: 800,
    });
    return {
      answered: true,
      answer: text,
      model: `openrouter/${modelId}`,
      facts: results,
      unavailable: failed,
    };
  }

  const response = await workspaceByokDispatch({
    workspaceId,
    model: config.byokModel,
    systemPrompt: buildOfficeSystemPrompt(agent),
    userPrompt: buildOfficeUserPrompt(question, results, failed),
    temperature: 0.2,
    maxTokens: 800,
    taskType: "workflow_automation",
  });
  return {
    answered: true,
    answer: response.text,
    model: response.model,
    facts: results,
    unavailable: failed,
  };
}

/** The business's own OpenRouter key, or null when it has none. */
async function resolveOwnOpenRouterKey(userId: string): Promise<string | null> {
  try {
    const { apiKey, source } = await resolveWorkspaceAiKey(userId, "OPENROUTER");
    return source === "byok" ? apiKey : null;
  } catch (err) {
    if (err instanceof NoWorkspaceKeyError) return null;
    throw err;
  }
}
