import { NextRequest, NextResponse } from "next/server";
import { getApiSession } from "@/lib/auth/get-api-session";
import { apiError, fromException } from "@/lib/api-errors";
import { leadFailureResponse } from "@/lib/leads/lead-http";
import { listLeadJobChoices } from "@/lib/leads/lead-job-choices";

type Context = { params: Promise<{ id: string }> };

/**
 * RA-8011 Slice C (D5): GET /api/leads/[id]/jobs, the jobs this lead may be
 * won into, by the same rule the PATCH applies. Read only. Never cached.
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
    const result = await listLeadJobChoices(session, id);
    if (!result.ok) return leadFailureResponse(request, result);
    return NextResponse.json(result.data, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return fromException(request, error, { stage: "lead-jobs" });
  }
}
