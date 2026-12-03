/**
 * RA-8203 — Kalach DRC / client-portal in-product concierge.
 * Grounded on approved client-help only; platform OpenRouter key; optional signed-in context.
 */

import { generateText } from "ai";
import type { NextRequest } from "next/server";
import { createMargotModel, getOpenRouterApiKey } from "@/lib/ai/openrouter";
import { apiError } from "@/lib/api-errors";
import { applyRateLimit } from "@/lib/rate-limiter";
import { prisma } from "@/lib/prisma";
import { authenticateClientRequest } from "@/lib/portal/client-jwt";
import { buildClientAccountContext } from "@/lib/portal/concierge/account-context";
import { finalizeConciergeReply } from "@/lib/portal/concierge/finalize-reply";
import { buildConciergeHelpCorpus } from "@/lib/portal/concierge/grounding";
import { getClientHelpArticle } from "@/lib/portal/client-help";
import { buildConciergeSystemPrompt } from "@/lib/portal/concierge/system-prompt";
import { sanitizeConciergeBrandName } from "@/lib/portal/concierge/sanitize-brand";
import { conciergeChatBodySchema } from "@/lib/portal/concierge/types";
import { validateConciergeConversation } from "@/lib/portal/concierge/validate-messages";
import { isClientConciergeServerEnabled } from "@/lib/portal/concierge/feature-flags";

export const runtime = "nodejs";
export const maxDuration = 45;

export async function POST(request: NextRequest) {
  if (!isClientConciergeServerEnabled()) {
    return apiError(request, {
      code: "NOT_FOUND",
      message: "Not found",
      status: 404,
    });
  }

  const rateLimited = await applyRateLimit(request, {
    maxRequests: 20,
    windowMs: 15 * 60 * 1000,
    prefix: "portal-concierge",
    memoryOnly: true,
  });
  if (rateLimited) return rateLimited;

  if (!getOpenRouterApiKey()) {
    return apiError(request, {
      code: "UPSTREAM_FAILED",
      message:
        "The concierge is temporarily unavailable. Please use Help articles or contact your restoration team.",
      status: 503,
      stage: "config",
    });
  }

  let json: unknown;
  try {
    json = await request.json();
  } catch {
    return apiError(request, {
      code: "VALIDATION",
      message: "Invalid JSON",
      status: 400,
    });
  }

  const parsed = conciergeChatBodySchema.safeParse(json);
  if (!parsed.success) {
    return apiError(request, {
      code: "VALIDATION",
      message: "Invalid messages",
      status: 400,
      context: { issues: parsed.error.flatten() },
    });
  }

  const { pageContext, brandName } = parsed.data;
  const helpArticleSlug = parsed.data.helpArticleSlug
    ? getClientHelpArticle(parsed.data.helpArticleSlug)?.slug
    : undefined;

  const validated = validateConciergeConversation(parsed.data.messages);
  if (!validated.ok) {
    return apiError(request, {
      code: "VALIDATION",
      message: "Invalid conversation",
      status: 400,
    });
  }
  const messages = validated.messages;
  const lastUser =
    [...messages].reverse().find((m) => m.role === "user")?.content ?? "";

  let accountContext: string | undefined;
  const claims = await authenticateClientRequest(request);
  if (claims?.clientId) {
    try {
      accountContext = await buildClientAccountContext(
        prisma,
        claims.clientId,
      );
    } catch {
      accountContext = undefined;
    }
  }

  const helpCorpus = buildConciergeHelpCorpus(
    lastUser,
    helpArticleSlug,
    pageContext,
  );
  const system = buildConciergeSystemPrompt({
    pageContext,
    helpCorpus,
    accountContext,
    brandName: sanitizeConciergeBrandName(brandName),
  });

  try {
    const result = await generateText({
      model: createMargotModel(),
      system,
      messages: messages.map((m) => ({
        role: m.role,
        content: m.content,
      })),
      maxOutputTokens: 700,
      temperature: 0.35,
    });

    const reply = finalizeConciergeReply(result.text);
    if (!reply) {
      return apiError(request, {
        code: "UPSTREAM_FAILED",
        message:
          "I could not form a clear answer. Try the Help section or contact your restoration team.",
        status: 502,
        stage: "generate",
      });
    }

    return Response.json({
      response: reply,
      sources: ["client-help"],
      escalated: /\b(contact your restoration|\/portal\/recovery)\b/i.test(reply),
    });
  } catch (err) {
    return apiError(request, {
      code: "INTERNAL",
      message:
        "Something went wrong answering your question. Please try again or open Help articles.",
      status: 500,
      err,
      stage: "generate",
    });
  }
}