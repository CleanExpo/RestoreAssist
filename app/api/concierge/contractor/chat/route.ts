/**
 * RA-8203 — Kalach/DRC contractor pilot concierge (dashboard).
 * Session + org scoped; platform OpenRouter; pilot-help corpus only.
 */

import { generateText } from "ai";
import { getServerSession } from "next-auth";
import type { NextRequest } from "next/server";
import { authOptions } from "@/lib/auth";
import { createMargotModel, getOpenRouterApiKey } from "@/lib/ai/openrouter";
import { apiError } from "@/lib/api-errors";
import { buildContractorOrgContext } from "@/lib/concierge/contractor/org-context";
import { buildPilotHelpCorpus } from "@/lib/concierge/contractor/grounding";
import { getPilotHelpArticle } from "@/lib/concierge/pilot-help";
import { buildContractorConciergeSystemPrompt } from "@/lib/concierge/contractor/system-prompt";
import { contractorConciergeChatBodySchema } from "@/lib/concierge/contractor/types";
import { isContractorConciergeServerEnabled } from "@/lib/concierge/contractor/feature-flags";
import { finalizeContractorConciergeReply } from "@/lib/concierge/contractor/finalize-reply";
import { sanitizeConciergeBrandName } from "@/lib/portal/concierge/sanitize-brand";
import { validateConciergeConversation } from "@/lib/portal/concierge/validate-messages";
import { applyRateLimit } from "@/lib/rate-limiter";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";
export const maxDuration = 45;

export async function POST(request: NextRequest) {
  if (!isContractorConciergeServerEnabled()) {
    return apiError(request, {
      code: "NOT_FOUND",
      message: "Not found",
      status: 404,
    });
  }

  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  }
  const userId = session.user.id;

  const rateLimited = await applyRateLimit(request, {
    maxRequests: 30,
    windowMs: 15 * 60 * 1000,
    prefix: "contractor-concierge",
    key: userId,
    memoryOnly: true,
  });
  if (rateLimited) return rateLimited;

  if (!getOpenRouterApiKey()) {
    return apiError(request, {
      code: "UPSTREAM_FAILED",
      message:
        "The concierge is temporarily unavailable. Try /dashboard/help or open a support ticket.",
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

  const parsed = contractorConciergeChatBodySchema.safeParse(json);
  if (!parsed.success) {
    return apiError(request, {
      code: "VALIDATION",
      message: "Invalid messages",
      status: 400,
      context: { issues: parsed.error.flatten() },
    });
  }

  const validated = validateConciergeConversation(parsed.data.messages);
  if (!validated.ok) {
    return apiError(request, {
      code: "VALIDATION",
      message: "Invalid conversation",
      status: 400,
    });
  }

  const caller = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      organizationId: true,
      organization: { select: { name: true } },
    },
  });
  const organizationId = caller?.organizationId;
  if (!organizationId) {
    return apiError(request, {
      code: "FORBIDDEN",
      message: "No organisation bound to this account",
      status: 403,
    });
  }

  const { pageContext, orgDisplayName } = parsed.data;
  const helpArticleSlug = parsed.data.helpArticleSlug
    ? getPilotHelpArticle(parsed.data.helpArticleSlug)?.slug
    : undefined;

  const messages = validated.messages;
  const lastUser =
    [...messages].reverse().find((m) => m.role === "user")?.content ?? "";

  let orgContext: string | undefined;
  try {
    orgContext = await buildContractorOrgContext(prisma, organizationId);
  } catch {
    orgContext = undefined;
  }

  const helpCorpus = buildPilotHelpCorpus(lastUser, helpArticleSlug, pageContext);
  const system = buildContractorConciergeSystemPrompt({
    pageContext,
    helpCorpus,
    orgContext,
    orgDisplayName:
      sanitizeConciergeBrandName(orgDisplayName) ??
      sanitizeConciergeBrandName(caller?.organization?.name ?? undefined),
  });

  try {
    const result = await generateText({
      model: createMargotModel(),
      system,
      messages: messages.map((m) => ({
        role: m.role,
        content: m.content,
      })),
      maxOutputTokens: 800,
      temperature: 0.35,
    });

    const reply = finalizeContractorConciergeReply(result.text);
    if (!reply) {
      return apiError(request, {
        code: "UPSTREAM_FAILED",
        message:
          "I could not form a clear answer. Try /dashboard/help or /dashboard/support.",
        status: 502,
        stage: "generate",
      });
    }

    return Response.json({
      response: reply,
      sources: ["pilot-help"],
      escalated: /\b(\/dashboard\/support|support ticket)\b/i.test(reply),
    });
  } catch (err) {
    return apiError(request, {
      code: "INTERNAL",
      message:
        "Something went wrong answering your question. Please try again or open /dashboard/support.",
      status: 500,
      err,
      stage: "generate",
    });
  }
}