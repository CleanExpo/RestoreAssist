/**
 * POST /api/knowledge-factory/evaluate
 *
 * Runs the Knowledge Factory engine on one job's site facts and returns
 * stop-work items, scope lines with reasons and citations, the clearance
 * plan and the next questions to ask.
 *
 * Internal and dark by default: 404 unless KNOWLEDGE_FACTORY_ENABLED is on.
 * Pure computation — no database read or write, no AI call, no prices — so it
 * needs a signed-in user and a rate limit, not a subscription or money gate.
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { applyRateLimit } from "@/lib/rate-limiter";
import { apiError, fromException } from "@/lib/api-errors";
import { runKnowledgeFactory } from "@/lib/knowledge-factory";
import { isKnowledgeFactoryEnabled } from "@/lib/knowledge-factory/flag";
import { EvaluateRequestSchema } from "@/lib/knowledge-factory/request";

export async function POST(request: NextRequest) {
  try {
    if (!isKnowledgeFactoryEnabled()) {
      return apiError(request, { code: "NOT_FOUND", message: "Not found", status: 404 });
    }

    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, { code: "UNAUTHORIZED", message: "Unauthorized", status: 401 });
    }

    const rateLimited = await applyRateLimit(request, {
      maxRequests: 60,
      prefix: "knowledge-factory",
      key: session.user.id,
    });
    if (rateLimited) return rateLimited;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return apiError(request, { code: "VALIDATION", message: "Body must be JSON", status: 400 });
    }

    const parsed = EvaluateRequestSchema.safeParse(body);
    if (!parsed.success) {
      return apiError(request, {
        code: "VALIDATION",
        message: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
        status: 400,
      });
    }

    const result = runKnowledgeFactory(parsed.data.facts, parsed.data.jurisdiction);
    return NextResponse.json({ data: result });
  } catch (err) {
    return fromException(request, err, { stage: "knowledge-factory.evaluate" });
  }
}
