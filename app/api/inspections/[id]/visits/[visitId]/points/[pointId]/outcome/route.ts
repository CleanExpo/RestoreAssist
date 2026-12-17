/**
 * Return-visit round — why a monitoring point has no reading today.
 *
 * PUT { outcome: "NO_ACCESS" | "MATERIAL_REMOVED" | "DRY_STOPPED" } records it.
 * PUT { outcome: null } undoes it ("Undo removed"): only a close made on this
 * visit is undone. There is no DELETE (D-028): the assigned technician creates
 * and updates field data, and an undone reason stays on record as cleared.
 * With an Idempotency-Key, a late resend returns the first answer, so it can
 * never put back a removal that was undone after it.
 */
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { apiError, fromException } from "@/lib/api-errors";
import { assertInspectionAssignedWrite } from "@/lib/auth/assert-tenancy";
import { getIdempotencyKey, withIdempotency } from "@/lib/idempotency";
import { notifyClientDryingChange } from "@/lib/pulse/notify-client-change";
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
    const keyResult = getIdempotencyKey(request);
    const key = keyResult.ok ? keyResult.key : null;
    return await withIdempotency(request, a.userId, async (rawBody) => {
      let body: { outcome?: unknown } | null = null;
      try {
        body = JSON.parse(rawBody);
      } catch {
        // Refused below: there is no outcome.
      }
      const args = {
        inspectionId: a.id,
        visitId: a.visitId,
        pointId: a.pointId,
        userId: a.userId,
        now: new Date(),
        idempotency: key ? { key, method: request.method, path: request.nextUrl.pathname, rawBody } : null,
      };
      if (body && body.outcome === null) {
        const cleared = await clearPointOutcome(a.scope, args);
        if (!cleared.ok) return visitRefusalResponse(request, cleared.refusal);
        // A point leaving or rejoining the round can change an area's drying state.
        void notifyClientDryingChange(a.id);
        return NextResponse.json({ data: cleared.value });
      }
      if (!isPointOutcome(body?.outcome)) {
        return apiError(request, {
          code: "VALIDATION",
          message: `outcome must be one of ${POINT_OUTCOME_VALUES.join(", ")}, or null to undo`,
          status: 400,
        });
      }
      const result = await setPointOutcome(a.scope, { ...args, outcome: body.outcome });
      if (!result.ok) return visitRefusalResponse(request, result.refusal);
      void notifyClientDryingChange(a.id);
      return NextResponse.json({ data: result.value });
    }, {
      // With a key, the write completed the cached answer in its transaction.
      successCompletedInHandler: key ? true : false,
    });
  } catch (error) {
    return fromException(request, error, { stage: "visit-point-outcome" });
  }
}
