import { NextRequest, NextResponse } from "next/server";
import { getApiSession } from "@/lib/auth/get-api-session";
import { apiError, fromException } from "@/lib/api-errors";
import { listLeadStageHistory } from "@/lib/leads/lead-history";
import { leadFailureResponse } from "@/lib/leads/lead-http";

type Context = { params: Promise<{ id: string }> };

/**
 * RA-8011 Slice C: GET /api/leads/[id]/history, a lead's stage moves, newest
 * first. Read only; reach is resolved in the service. Never cached.
 */
export async function GET(request: NextRequest, { params }: Context) {
  try {
    const session = await getApiSession(request);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }
    const { id } = await params;
    const result = await listLeadStageHistory(session, id);
    if (!result.ok) return leadFailureResponse(request, result);
    return NextResponse.json(result.data, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return fromException(request, error, { stage: "lead-history" });
  }
}
