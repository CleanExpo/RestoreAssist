/**
 * Return-visit round — why a monitoring point has no reading today.
 *
 * PUT    { outcome: "NO_ACCESS" | "MATERIAL_REMOVED" | "DRY_STOPPED" }
 * DELETE undoes it ("Undo removed"): only a close made on this visit is undone.
 */
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { apiError, fromException } from "@/lib/api-errors";
import { assertInspectionAssignedWrite } from "@/lib/auth/assert-tenancy";
import { visitRefusalResponse } from "@/lib/site-visits/visit-writes";
import { clearPointOutcome, setPointOutcome } from "@/lib/site-visits/visit-round-writes";
import { isPointOutcome, POINT_OUTCOME_VALUES } from "@/lib/site-visits/visit-round";

type Ctx = { params: Promise<{ id: string; visitId: string; pointId: string }> };

async function authorise(request: NextRequest, ctx: Ctx) {
  const session = await getServerSession(authOptions);
  const { id, visitId, pointId } = await ctx.params;
  const tenancy = await assertInspectionAssignedWrite(session, id);
  if (!tenancy.ok) {
    return {
      refusal:
        tenancy.status === 401
          ? apiError(request, { code: "UNAUTHORIZED", message: "Unauthorized", status: 401 })
          : apiError(request, { code: "NOT_FOUND", message: "Inspection not found", status: 404 }),
    } as const;
  }
  return { id, visitId, pointId, userId: session!.user!.id, scope: tenancy.data.inspectionManyWhere } as const;
}

export async function PUT(request: NextRequest, ctx: Ctx) {
  try {
    const a = await authorise(request, ctx);
    if ("refusal" in a) return a.refusal;
    const body = (await request.json().catch(() => null)) as { outcome?: unknown } | null;
    if (!isPointOutcome(body?.outcome)) {
      return apiError(request, {
        code: "VALIDATION",
        message: `outcome must be one of ${POINT_OUTCOME_VALUES.join(", ")}`,
        status: 400,
      });
    }
    const result = await setPointOutcome(a.scope, {
      inspectionId: a.id,
      visitId: a.visitId,
      pointId: a.pointId,
      userId: a.userId,
      outcome: body.outcome,
      now: new Date(),
    });
    if (!result.ok) return visitRefusalResponse(request, result.refusal);
    return NextResponse.json({ data: result.value });
  } catch (error) {
    return fromException(request, error, { stage: "visit-point-outcome" });
  }
}

export async function DELETE(request: NextRequest, ctx: Ctx) {
  try {
    const a = await authorise(request, ctx);
    if ("refusal" in a) return a.refusal;
    const result = await clearPointOutcome(a.scope, {
      inspectionId: a.id,
      visitId: a.visitId,
      pointId: a.pointId,
      userId: a.userId,
      now: new Date(),
    });
    if (!result.ok) return visitRefusalResponse(request, result.refusal);
    return NextResponse.json({ data: result.value });
  } catch (error) {
    return fromException(request, error, { stage: "visit-point-outcome-undo" });
  }
}
