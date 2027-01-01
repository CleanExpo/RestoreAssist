/**
 * Return-visit round — POST /api/inspections/[id]/visits/[visitId]/points
 *
 * Add a monitoring point on an open visit: room, material, optional position,
 * drawn room and first reading. An Idempotency-Key header makes a
 * resend after a dropped connection return the first answer, not a second point.
 */
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { apiError, fromException } from "@/lib/api-errors";
import { assertInspectionAssignedWrite } from "@/lib/auth/assert-tenancy";
import { getIdempotencyKey, withIdempotency } from "@/lib/idempotency";
import { notifyClientDryingChange } from "@/lib/pulse/notify-client-change";
import { visitRefusalResponse } from "@/lib/site-visits/visit-writes";
import { addPoint } from "@/lib/site-visits/visit-round-writes";
import { parseNewPoint } from "@/lib/site-visits/visit-round";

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
    const userId = session!.user!.id;
    const keyResult = getIdempotencyKey(request);
    const key = keyResult.ok ? keyResult.key : null;
    return await withIdempotency(request, userId, async (rawBody) => {
      let body: unknown;
      try {
        body = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        return apiError(request, { code: "VALIDATION", message: "Invalid JSON body", status: 400 });
      }
      const parsed = parseNewPoint(body);
      if (!parsed.ok) return apiError(request, { code: "VALIDATION", message: parsed.error, status: 400 });
      const result = await addPoint(tenancy.data.inspectionManyWhere, {
        inspectionId: id,
        visitId,
        userId,
        data: parsed.data,
        now: new Date(),
        idempotency: key ? { key, method: request.method, path: request.nextUrl.pathname, rawBody } : null,
      });
      if (!result.ok) return visitRefusalResponse(request, result.refusal);
      // A job's first point, read or not, changes what the client is shown. Pulse
      // notifications are off unless the job opts in.
      void notifyClientDryingChange(id);
      return NextResponse.json({ data: result.value }, { status: 201 });
    }, {
      // With a key, addPoint completed the cached answer inside its own
      // transaction, so the wrapper must not try to complete it again.
      successCompletedInHandler: key ? true : false,
    });
  } catch (error) {
    return fromException(request, error, { stage: "visit-point-add" });
  }
}
