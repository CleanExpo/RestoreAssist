/**
 * Gap sweep 17/12/2026, item 1 — place a hire unit on the job.
 *
 * POST /api/inspections/[id]/visits/[visitId]/equipment
 *   body: { unitLabel, equipmentType }
 *
 * Field-data write (D-028): the owner's reach or the assigned technician.
 * Every decision (visit open, job open, label not already on site) is made
 * under the job's row lock in lib/site-visits/visit-writes.ts; this route
 * makes no database read.
 */
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { apiError, fromException } from "@/lib/api-errors";
import { assertInspectionAssignedWrite } from "@/lib/auth/assert-tenancy";
import { parseUnitPlacement } from "@/lib/billable/unit-input";
import { placeEquipmentUnit, visitRefusalResponse } from "@/lib/site-visits/visit-writes";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; visitId: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    const { id, visitId } = await params;
    const tenancy = await assertInspectionAssignedWrite(session, id);
    if (!tenancy.ok) {
      return tenancy.status === 401
        ? apiError(request, { code: "UNAUTHORIZED", message: "Unauthorized", status: 401 })
        : apiError(request, { code: "NOT_FOUND", message: "Inspection not found", status: 404 });
    }
    const parsed = parseUnitPlacement(await request.json().catch(() => null));
    if (!parsed.ok) {
      return apiError(request, { code: "VALIDATION", message: parsed.error, status: 400 });
    }
    const result = await placeEquipmentUnit(tenancy.data.inspectionManyWhere, {
      inspectionId: id,
      visitId,
      userId: session!.user!.id,
      ...parsed.data,
      now: new Date(),
    });
    if (!result.ok) return visitRefusalResponse(request, result.refusal);
    return NextResponse.json({ data: result.value }, { status: 201 });
  } catch (error) {
    return fromException(request, error, { stage: "site-equipment-place" });
  }
}
