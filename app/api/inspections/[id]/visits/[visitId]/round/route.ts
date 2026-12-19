/**
 * Return-visit round — GET /api/inspections/[id]/visits/[visitId]/round
 *
 * Each monitoring point measured on this visit, with its last reading from an
 * earlier visit, today's reading or reason, and "done of total". Read-only.
 */
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { apiError, fromException } from "@/lib/api-errors";
import { assertInspectionReadable } from "@/lib/auth/assert-tenancy";
import { loadVisitRound } from "@/lib/site-visits/visit-round-writes";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; visitId: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    const { id, visitId } = await params;
    const tenancy = await assertInspectionReadable(session, id);
    if (!tenancy.ok) {
      return tenancy.status === 401
        ? apiError(request, { code: "UNAUTHORIZED", message: "Unauthorized", status: 401 })
        : apiError(request, { code: "NOT_FOUND", message: "Inspection not found", status: 404 });
    }
    const round = await loadVisitRound(id, visitId);
    if (!round) return apiError(request, { code: "NOT_FOUND", message: "Site visit not found", status: 404 });
    return NextResponse.json({ data: round });
  } catch (error) {
    return fromException(request, error, { stage: "visit-round-read" });
  }
}
