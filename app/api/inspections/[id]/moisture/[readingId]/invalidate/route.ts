import { reopenPointAfterInvalidation } from "@/lib/site-visits/reopen-point";
import { VisitRefusal, visitRefusalResponse } from "@/lib/site-visits/visit-writes";
import { NextRequest, NextResponse } from "next/server";
import { notifyClientDryingChange } from "@/lib/pulse/notify-client-change";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import { resolveInspectionWrite, writeWithinInspectionScope } from "@/lib/auth/assert-tenancy";
import { sanitizeString } from "@/lib/sanitize";

/**
 * POST — invalidate a moisture reading (P2 / V1 P1-3). Source row is retained;
 * drying/PDF logic excludes invalidatedAt != null.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; readingId: string }> },
) {
  try {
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

    let body: Record<string, unknown> = {};
    try {
      const parsed = await request.json();
      if (parsed && typeof parsed === "object") body = parsed;
    } catch {
      body = {};
    }

    const reasonRaw = body.reason ?? body.invalidationReason;
    const reason =
      typeof reasonRaw === "string" && reasonRaw.trim()
        ? sanitizeString(reasonRaw.trim(), 2000)
        : null;
    if (!reason) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Invalidation reason is required",
        status: 400,
      });
    }

    const replacementReadingId =
      typeof body.replacementReadingId === "string" &&
      body.replacementReadingId.trim()
        ? body.replacementReadingId.trim()
        : null;

    if (replacementReadingId) {
      const replacement = await prisma.moistureReading.findFirst({
        where: {
          id: replacementReadingId,
          inspectionId: id,
          invalidatedAt: null,
        },
        select: { id: true },
      });
      if (!replacement) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Replacement reading not found on this job",
          status: 422,
        });
      }
    }

    const existing = await prisma.moistureReading.findFirst({
      where: {
        id: readingId,
        inspectionId: id,
        ...(tenancy.data.childInspectionFilter && {
          inspection: tenancy.data.childInspectionFilter,
        }),
      },
      select: { id: true, invalidatedAt: true, moistureLevel: true },
    });
    if (!existing) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Reading not found",
        status: 404,
      });
    }
    if (existing.invalidatedAt) {
      return apiError(request, {
        code: "CONFLICT",
        message: "Reading is already invalidated",
        status: 409,
      });
    }

    const now = new Date();
    const userId = session!.user!.id;

    // Conditional on still being valid: a second invalidation, or one racing
    // a return-visit edit of the same reading, changes nothing instead of
    // overwriting who invalidated it and why. Postgres re-checks the condition
    // after a concurrent write to the row commits.
    //
    // Under the job lock a visit submission takes (the job row, as
    // underJobLock claims it): a submission's "every point has a reading"
    // check and this invalidation can no longer interleave, so a visit is
    // never submitted on a reading invalidated mid-check.
    const outcome = await writeWithinInspectionScope(
      tenancy.data.inspectionManyWhere,
      { updatedAt: now },
      async (tx) => {
        // Checked again under the lock: the replacement may have been
        // invalidated since the check above.
        if (
          replacementReadingId &&
          !(await tx.moistureReading.findFirst({
            where: { id: replacementReadingId, inspectionId: id, invalidatedAt: null },
            select: { id: true },
          }))
        ) {
          throw new VisitRefusal(422, "VALIDATION", "Replacement reading not found on this job");
        }
        const invalidated = await tx.moistureReading.updateMany({
          // Only the measurement this request saw: one corrected on a return
          // visit in between is not the one being called wrong.
          where: { id: readingId, inspectionId: id, invalidatedAt: null, moistureLevel: existing.moistureLevel },
          data: {
            invalidatedAt: now,
            invalidatedByUserId: userId,
            invalidationReason: reason,
            replacementReadingId,
          },
        });
        // Thrown, so the claim on the job row rolls back with it.
        if (invalidated.count === 0) {
          throw new VisitRefusal(409, "CONFLICT", "This reading was just changed or invalidated. Reload and check it again.");
        }
        await reopenPointAfterInvalidation(tx, id, readingId, userId, now);
        await tx.auditLog.create({
          data: {
            inspectionId: id,
            action: "Moisture reading invalidated",
            entityType: "MoistureReading",
            entityId: readingId,
            userId,
            changes: JSON.stringify({
              reason,
              replacementReadingId,
              invalidatedAt: now.toISOString(),
            }),
          },
        });
        return "DONE" as const;
      },
    );
    if (outcome === null) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Reading not found",
        status: 404,
      });
    }

    void notifyClientDryingChange(id);

    return NextResponse.json({
      success: true,
      reading: {
        id: readingId,
        invalidatedAt: now.toISOString(),
        replacementReadingId,
      },
    });
  } catch (error) {
    if (error instanceof VisitRefusal) return visitRefusalResponse(request, error);
    return fromException(request, error, { stage: "invalidate-moisture-reading" });
  }
}
