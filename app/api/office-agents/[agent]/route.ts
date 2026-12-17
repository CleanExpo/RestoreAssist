/**
 * Office agents (founder, 17/12/2026): the admin agent and the business owner
 * agent. Phase 1, read-only.
 *
 *   GET  /api/office-agents/admin   → 200 { data: { facts, unavailable } }
 *   GET  /api/office-agents/owner   → 200 { data: { facts, unavailable } }
 *   POST /api/office-agents/{agent} { question }
 *        → 200 { data: { answered: true, answer, model, facts, unavailable } }
 *        → 200 { data: { answered: false, reason: "no_ai_key", facts, unavailable } }
 *
 * Who may call:
 *   admin  a DB-validated ADMIN (verifyAdminFromDb).
 *   owner  the firm owner: a DB-validated ADMIN who owns their organisation
 *          (verifyTenantAdmin). The owner agent reads money.
 *
 * GET makes no AI call. POST answers on the business's own AI key, so it sits
 * behind the subscription gate before any key is resolved.
 */

import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { z } from "zod";
import { authOptions } from "@/lib/auth";
import { verifyAdminFromDb, verifyTenantAdmin } from "@/lib/admin-auth";
import { apiError, fromException } from "@/lib/api-errors";
import { applyRateLimit } from "@/lib/rate-limiter";
import { requireActiveSubscription } from "@/lib/billing/subscription-gate";
import { gatherOfficeFacts, OfficeToolRefusal } from "@/lib/office-agents/dispatch";
import { answerOfficeQuestion, MAX_QUESTION_CHARS } from "@/lib/office-agents/ask";
import type { OfficeAgent, OfficeToolContext } from "@/lib/office-agents/types";

export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

const AGENTS: readonly OfficeAgent[] = ["admin", "owner"];

const askSchema = z
  .object({ question: z.string().trim().min(1).max(MAX_QUESTION_CHARS) })
  .strict();

type RouteContext = { params: Promise<{ agent: string }> };

async function authorise(
  request: NextRequest,
  context: RouteContext,
): Promise<
  | { response: NextResponse }
  | { agent: OfficeAgent; ctx: OfficeToolContext }
> {
  const { agent: raw } = await context.params;
  if (!(AGENTS as readonly string[]).includes(raw)) {
    return {
      response: apiError(request, {
        code: "NOT_FOUND",
        message: "Unknown assistant",
        status: 404,
      }),
    };
  }
  const agent = raw as OfficeAgent;
  const session = await getServerSession(authOptions);
  const auth =
    agent === "owner"
      ? await verifyTenantAdmin(session)
      : await verifyAdminFromDb(session);
  if (auth.response) return { response: auth.response };
  const user = auth.user!;
  return {
    agent,
    ctx: {
      userId: user.id,
      organizationId: user.organizationId ?? null,
      session: { user: { id: user.id, role: user.role } },
    },
  };
}

async function limitOfficeAgentCalls(request: NextRequest, agent: OfficeAgent, userId: string) {
  return applyRateLimit(request, {
    windowMs: 60_000,
    maxRequests: 20,
    prefix: `office-agent-${agent}`,
    key: userId,
    failClosedOnUpstashError: true,
  });
}

function refusal(request: NextRequest, err: OfficeToolRefusal) {
  return apiError(request, {
    code: err.status === 401 ? "UNAUTHORIZED" : err.status === 400 ? "VALIDATION" : "FORBIDDEN",
    message: "Not available for this account",
    status: err.status,
  });
}

export async function GET(request: NextRequest, context: RouteContext) {
  try {
    const auth = await authorise(request, context);
    if ("response" in auth) return auth.response;
    const limited = await limitOfficeAgentCalls(request, auth.agent, auth.ctx.userId);
    if (limited) return limited;

    const { results, failed } = await gatherOfficeFacts(auth.agent, auth.ctx);
    return NextResponse.json({ data: { facts: results, unavailable: failed } });
  } catch (err) {
    if (err instanceof OfficeToolRefusal) return refusal(request, err);
    return fromException(request, err);
  }
}

export async function POST(request: NextRequest, context: RouteContext) {
  try {
    const auth = await authorise(request, context);
    if ("response" in auth) return auth.response;
    const limited = await limitOfficeAgentCalls(request, auth.agent, auth.ctx.userId);
    if (limited) return limited;

    const body = askSchema.safeParse(await request.json().catch(() => null));
    if (!body.success) {
      return apiError(request, {
        code: "VALIDATION",
        message: `Send a question of up to ${MAX_QUESTION_CHARS} characters`,
        status: 400,
      });
    }

    const subscriptionGate = await requireActiveSubscription(auth.ctx.userId);
    if (subscriptionGate) return subscriptionGate;

    const answer = await answerOfficeQuestion(auth.agent, body.data.question, auth.ctx);
    return NextResponse.json({ data: answer });
  } catch (err) {
    if (err instanceof OfficeToolRefusal) return refusal(request, err);
    return fromException(request, err);
  }
}
