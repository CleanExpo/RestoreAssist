import { NextRequest, NextResponse } from "next/server";
import { getApiSession } from "@/lib/auth/get-api-session";
import { apiError, fromException } from "@/lib/api-errors";
import { leadFailureResponse } from "@/lib/leads/lead-http";
import { findLeadOrphans } from "@/lib/leads/lead-orphans";

/**
 * RA-8011 Slice C: GET /api/leads/orphans, the board's "Needs attention"
 * report for the caller's own organisation. Read only; reach is resolved in
 * the service. Live tenant data, so never cached.
 */
export async function GET(request: NextRequest) {
  try {
    const session = await getApiSession(request);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }
    const result = await findLeadOrphans(session);
    if (!result.ok) return leadFailureResponse(request, result);
    return NextResponse.json(
      { report: result.data },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return fromException(request, error, { stage: "lead-orphans" });
  }
}
