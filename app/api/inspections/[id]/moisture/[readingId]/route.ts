import { reopenPointAfterInvalidation } from "@/lib/site-visits/reopen-point";
import { VisitRefusal, visitRefusalResponse } from "@/lib/site-visits/visit-writes";
import { NextRequest, NextResponse } from "next/server";
import { notifyClientDryingChange } from "@/lib/pulse/notify-client-change";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import {
  assertInspectionAssignedWrite,
  resolveInspectionWrite,
  writeWithinInspectionScope,
} from "@/lib/auth/assert-tenancy";

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; readingId: string }> },
) {
  // P2 / V1 P1-3 — legacy DELETE becomes controlled invalidation (row retained).
  const session = await getServerSession(authOptions);
  const { id, readingId } = await params;
  const tenancy = await resolveInspectionWrite(session, id);
  if (!tenancy.ok) {
    return apiError(request, {
      code:
        tenancy.status === 401
          ? "UNAUTHORIZED"
          : tenancy.status === 403
            ? "FORBIDDEN"
            : "NOT_FOUND",
      message: tenancy.reason,
      status: tenancy.status,
    });
  }
  try {
    const now = new Date();
    const userId = session!.user!.id;
    const reason =
      "Removed via delete action (legacy API — reading retained for audit)";
    // Under the same job lock a visit submission takes, so the two never
    // interleave (see the invalidate route).
    const done = await writeWithinInspectionScope(
      tenancy.data.inspectionManyWhere,
      { updatedAt: now },
      async (tx) => {
        const updated = await tx.moistureReading.updateMany({
          where: {
            id: readingId,
            inspectionId: id,
            invalidatedAt: null,
            ...(tenancy.data.childInspectionFilter && {
              inspection: tenancy.data.childInspectionFilter,
            }),
          },
          data: {
            invalidatedAt: now,
            invalidatedByUserId: userId,
            invalidationReason: reason,
          },
        });
        // Thrown, so the claim on the job row rolls back with it.
        if (updated.count === 0) throw new VisitRefusal(404, "NOT_FOUND", "Reading not found");
        await reopenPointAfterInvalidation(tx, id, readingId, userId, now);
        await tx.auditLog.create({
          data: {
            inspectionId: id,
            action: "Moisture reading invalidated",
            entityType: "MoistureReading",
            entityId: readingId,
            userId,
            changes: JSON.stringify({ reason, invalidatedAt: now.toISOString() }),
          },
        });
        return true;
      },
    );
    if (!done) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Reading not found",
        status: 404,
      });
    }
    void notifyClientDryingChange(id);
    return NextResponse.json({ success: true, invalidated: true });
  } catch (error) {
    if (error instanceof VisitRefusal) return visitRefusalResponse(request, error);
    return fromException(request, error, { stage: "delete-moisture-reading" });
  }
}

/**
 * RA-7713 part 12 — set (or clear) a reading's floor-plan position.
 *
 * Body: { mapX: number, mapY: number } normalised 0-1 (clamped, as the
 * collection POST does), or { mapX: null, mapY: null } to unplace it. Writes
 * ONLY mapX/mapY. Scoped by assertInspectionAssignedWrite so the update re-asserts
 * the caller's write reach atomically.
 */
function parseCoordinate(value: unknown): number | null | undefined {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.min(1, Math.max(0, value));
}

function parseMoistureFlag(value: unknown): boolean {
  if (value === true || value === "true" || value === 1 || value === "1") {
    return true;
  }
  return false;
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; readingId: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    const { id, readingId } = await params;
    const tenancy = await assertInspectionAssignedWrite(session, id);
    if (!tenancy.ok) {
      return apiError(request, {
        code:
          tenancy.status === 401
            ? "UNAUTHORIZED"
            : tenancy.status === 403
              ? "FORBIDDEN"
              : "NOT_FOUND",
        message: tenancy.reason,
        status: tenancy.status,
      });
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      body = undefined;
    }
    const raw = (body && typeof body === "object" ? body : {}) as Record<
      string,
      unknown
    >;
    const hasMap =
      raw.mapX !== undefined ||
      raw.mapY !== undefined ||
      Object.prototype.hasOwnProperty.call(raw, "mapX") ||
      Object.prototype.hasOwnProperty.call(raw, "mapY");
    const hasFlags =
      raw.isBaseline !== undefined || raw.isMonitoringPoint !== undefined;

    // The scope filter sits on each write below, so the D-028 guard can see
    // that every write re-checks the caller's reach (field-data-write-gate).
    const where = {
      id: readingId,
      inspectionId: id,
      invalidatedAt: null,
    };

    if (hasMap) {
      const mapX = parseCoordinate(raw.mapX);
      const mapY = parseCoordinate(raw.mapY);
      if (
        mapX === undefined ||
        mapY === undefined ||
        (mapX === null) !== (mapY === null)
      ) {
        return apiError(request, {
          code: "VALIDATION",
          message:
            "mapX and mapY must both be numbers between 0 and 1, or both null",
          status: 400,
        });
      }

      const updated = await prisma.moistureReading.updateMany({
        where: { ...where, inspection: tenancy.data.childInspectionFilter },
        data: { mapX, mapY },
      });
      if (updated.count === 0) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Reading not found",
          status: 404,
        });
      }
      return NextResponse.json({ reading: { id: readingId, mapX, mapY } });
    }

    if (hasFlags) {
      // A reading on a permanent monitoring point is that point's measurement:
      // its role is fixed. Turning it into a reference (baseline) or taking it
      // out of monitoring would change drying sign-off from outside the round,
      // even on a submitted visit.
      const onPoint = await prisma.moistureReading.findFirst({
        where: { ...where, inspection: tenancy.data.childInspectionFilter },
        select: { pointId: true },
      });
      if (!onPoint) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Reading not found",
          status: 404,
        });
      }
      if (onPoint.pointId) {
        return apiError(request, {
          code: "CONFLICT",
          message:
            "This reading belongs to a monitoring point, so it can't be made a reference or taken out of monitoring. Invalidate it instead if it's wrong.",
          status: 409,
        });
      }
      const data: { isBaseline?: boolean; isMonitoringPoint?: boolean } = {};
      if (raw.isBaseline !== undefined) {
        data.isBaseline = parseMoistureFlag(raw.isBaseline);
      }
      if (raw.isMonitoringPoint !== undefined) {
        data.isMonitoringPoint = parseMoistureFlag(raw.isMonitoringPoint);
      }
      // pointId: null re-checks at write time: a reading tied to a point in
      // between is left alone.
      const updated = await writeWithinInspectionScope(
        tenancy.data.inspectionManyWhere,
        { updatedAt: new Date() },
        async (tx) => {
          const changed = await tx.moistureReading.updateMany({
            where: { ...where, pointId: null, inspection: tenancy.data.childInspectionFilter },
            data,
          });
          if (changed.count === 0) throw new VisitRefusal(404, "NOT_FOUND", "Reading not found");
          return true;
        },
      );
      if (!updated) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Reading not found",
          status: 404,
        });
      }
      return NextResponse.json({ reading: { id: readingId, ...data } });
    }

    return apiError(request, {
      code: "VALIDATION",
      message:
        "Provide mapX/mapY for placement or isBaseline/isMonitoringPoint for role flags",
      status: 400,
    });
  } catch (error) {
    if (error instanceof VisitRefusal) return visitRefusalResponse(request, error);
    return fromException(request, error, { stage: "place-moisture-reading" });
  }
}
