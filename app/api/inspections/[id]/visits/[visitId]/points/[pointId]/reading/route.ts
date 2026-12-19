/**
 * Return-visit round — PUT /api/inspections/[id]/visits/[visitId]/points/[pointId]/reading
 *
 * Save today's reading on a monitoring point ({ moistureLevel }). Saving again
 * before the visit is submitted changes it. With an Idempotency-Key, a late
 * resend returns the first answer instead of overwriting a newer value.
 */
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { apiError, fromException } from "@/lib/api-errors";
import { assertInspectionAssignedWrite } from "@/lib/auth/assert-tenancy";
import { getIdempotencyKey, withIdempotency } from "@/lib/idempotency";
import { notifyClientDryingChange } from "@/lib/pulse/notify-client-change";
import { visitRefusalResponse } from "@/lib/site-visits/visit-writes";
import { saveReading } from "@/lib/site-visits/visit-round-writes";
import { parseMoistureLevel } from "@/lib/site-visits/visit-round";

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; visitId: string; pointId: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    const { id, visitId, pointId } = await params;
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
      let body: { moistureLevel?: unknown } | null = null;
      try {
        body = JSON.parse(rawBody);
      } catch {
        // Refused below: there is no moisture level.
      }
      const moistureLevel = parseMoistureLevel(body?.moistureLevel);
      if (moistureLevel === null) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Moisture level must be a number from 0 to 100",
          status: 400,
        });
      }
      const result = await saveReading(tenancy.data.inspectionManyWhere, {
        inspectionId: id,
        visitId,
        pointId,
        userId,
        moistureLevel,
        now: new Date(),
        idempotency: key ? { key, method: request.method, path: request.nextUrl.pathname, rawBody } : null,
      });
      if (!result.ok) return visitRefusalResponse(request, result.refusal);
      // As the moisture route does; Pulse notifications are off unless the job opts in.
      if (result.value.changed) void notifyClientDryingChange(id);
      return NextResponse.json({ data: result.value });
    }, {
      // With a key, saveReading completed the cached answer in its transaction.
      successCompletedInHandler: key ? true : false,
    });
  } catch (error) {
    return fromException(request, error, { stage: "visit-point-reading" });
  }
}
