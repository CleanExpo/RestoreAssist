/**
 * Gap sweep 17/12/2026, item 1 — take a hire unit off the job.
 *
 * PATCH /api/inspections/[id]/visits/[visitId]/equipment/[unitId]
 *   body: { removed: true }
 *
 * Recorded against the open visit that removed it. Decisions are made under
 * the job's row lock (lib/site-visits/visit-writes.ts); no database read here.
 */
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { apiError, fromException } from "@/lib/api-errors";
import { assertInspectionAssignedWrite } from "@/lib/auth/assert-tenancy";
import { removeEquipmentUnit, visitRefusalResponse } from "@/lib/site-visits/visit-writes";

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; visitId: string; unitId: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    const { id, visitId, unitId } = await params;
    const tenancy = await assertInspectionAssignedWrite(session, id);
    if (!tenancy.ok) {
      return tenancy.status === 401
        ? apiError(request, { code: "UNAUTHORIZED", message: "Unauthorized", status: 401 })
        : apiError(request, { code: "NOT_FOUND", message: "Inspection not found", status: 404 });
    }
    const body = (await request.json().catch(() => null)) as unknown;
    const ok =
      !!body &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      Object.keys(body).length === 1 &&
      (body as Record<string, unknown>).removed === true;
    if (!ok) {
      return apiError(request, { code: "VALIDATION", message: "Send { removed: true } to remove the unit", status: 400 });
    }
    const result = await removeEquipmentUnit(tenancy.data.inspectionManyWhere, {
      inspectionId: id,
      visitId,
      unitId,
      userId: session!.user!.id,
      now: new Date(),
    });
    if (!result.ok) return visitRefusalResponse(request, result.refusal);
    return NextResponse.json({ data: result.value });
  } catch (error) {
    return fromException(request, error, { stage: "site-equipment-remove" });
  }
}
