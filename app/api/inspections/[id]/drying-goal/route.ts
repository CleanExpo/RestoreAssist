/**
 * Drying Goal Validation — moisture drying-goal gate (RA-8508: the goal is the
 * job's reference reading from unaffected like material; guide values otherwise)
 *
 * GET  /api/inspections/[id]/drying-goal  — Get current drying goal status
 * POST /api/inspections/[id]/drying-goal  — Create/initialise drying goal record
 * PUT  /api/inspections/[id]/drying-goal  — Evaluate all moisture readings against EMC targets.
 *                                           If ALL readings ≤ target, marks goalAchieved = true
 *                                           and stamps goalAchievedAt with current timestamp.
 *                                           Returns "ACHIEVED" or "IN_PROGRESS" with gap detail.
 */

import { NextRequest, NextResponse } from "next/server";
import { notifyClientDryingChange } from "@/lib/pulse/notify-client-change";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
  assertInspectionAssignedWrite,
  assertInspectionReadable,
  writeWithinInspectionScope,
} from "@/lib/auth/assert-tenancy";
import {
  DRYING_GOAL_BASIS_RECORD,
  MOISTURE_GUIDE_VALUES,
  dryingGoalAchievedMessage,
  dryingGoalCertificate,
  dryingGoalProgressMessage,
  evaluateDryingGoal,
  pickReferenceReadings,
} from "@/lib/iicrc-dry-standards";
import { computeTargetCurve } from "@/lib/drying/target-curve";
import { withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import { latestMonitoringReadingsForDryingGoal } from "@/lib/moisture/latest-monitoring-readings";
import { currentDryness, DRYNESS_READING_SELECT, type CurrentDryness } from "@/lib/drying/current-dryness";

// Guide snapshot stored on the record at POST. At evaluation time a job's
// reference reading for the material always wins over this snapshot.
function buildMaterialTargets(): Record<string, number> {
  const targets: Record<string, number> = {};
  for (const std of MOISTURE_GUIDE_VALUES) {
    targets[std.material] = std.dryThreshold;
  }
  return targets;
}

interface RouteParams {
  params: Promise<{ id: string }>;
}

export async function GET(request: NextRequest, { params }: RouteParams) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    const { id: inspectionId } = await params;

    // D-028 / D-023: the assigned technician reads back the goal they set.
    const tenancy = await assertInspectionReadable(session, inspectionId);
    if (!tenancy.ok) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      });
    }

    const record = await (prisma as any).dryingGoalRecord.findUnique({
      where: { inspectionId },
    });

    // Additive: compute target curve when the record has enough context.
    // targetClass and targetCategory are stored on the record from POST.
    // roomVolumeM3 and dehumidifierCapacityLpd use sensible defaults when absent
    // (technicians can pass them as query params for a more precise curve).
    let targetCurve = null;
    let projectedCompletion = null;

    if (record) {
      // Read the highest initial moisture reading for this inspection (if any)
      const readings = await prisma.moistureReading.findMany({
        where: { inspectionId },
        select: { moistureLevel: true, surfaceType: true },
        take: 200,
        orderBy: { recordedAt: "desc" },
      });

      if (readings.length > 0) {
        const maxMC = Math.max(
          ...readings.map((r: { moistureLevel: number }) => r.moistureLevel),
        );
        // Derive material from most common surfaceType in readings
        const surfaceCounts: Record<string, number> = {};
        for (const r of readings) {
          surfaceCounts[r.surfaceType] =
            (surfaceCounts[r.surfaceType] || 0) + 1;
        }
        const primarySurface =
          Object.entries(surfaceCounts).sort((a, b) => b[1] - a[1])[0]?.[0] ??
          "other";

        // Optional query params for more precise curve
        const url = new URL(request.url);
        const roomVolumeM3 = parseFloat(
          url.searchParams.get("roomVolumeM3") ?? "25",
        );
        const dehumidifierCapacityLpd = parseFloat(
          url.searchParams.get("dehumidifierCapacityLpd") ?? "50",
        );

        const curve = computeTargetCurve({
          initialMC: maxMC,
          materialType: primarySurface,
          category: record.targetCategory ?? "Category 2",
          waterClass: record.targetClass ?? "Class 2",
          roomVolumeM3: isNaN(roomVolumeM3) ? 25 : roomVolumeM3,
          dehumidifierCapacityLpd: isNaN(dehumidifierCapacityLpd)
            ? 50
            : dehumidifierCapacityLpd,
        });

        targetCurve = curve;
        projectedCompletion = {
          day: curve.projectedCompletionDay,
          standardsRef: curve.standardsRef,
        };
      }
    }

    return NextResponse.json({
      dryingGoal: record,
      targetCurve,
      projectedCompletion,
    });
  } catch (error) {
    return fromException(request, error, { stage: "drying-goal-get" });
  }
}

export async function POST(request: NextRequest, { params }: RouteParams) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  }
  const userId = session.user.id;
  const { id: inspectionId } = await params;

  // RA-1266: prevents duplicate drying-goal row creation on retry.
  return withIdempotency(request, userId, async (rawBody) => {
    try {
      let body: any;
      try {
        body = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid JSON body",
          status: 400,
        });
      }
      const { targetCategory, targetClass } = body as {
        targetCategory: string;
        targetClass: string;
      };

      const VALID_TARGET_CATEGORIES = [
        "Category 1",
        "Category 2",
        "Category 3",
      ] as const;
      const VALID_TARGET_CLASSES = [
        "Class 1",
        "Class 2",
        "Class 3",
        "Class 4",
      ] as const;

      if (
        !VALID_TARGET_CATEGORIES.includes(
          targetCategory as (typeof VALID_TARGET_CATEGORIES)[number],
        )
      ) {
        return apiError(request, {
          code: "VALIDATION",
          message: `targetCategory must be one of: ${VALID_TARGET_CATEGORIES.join(", ")}`,
          status: 400,
        });
      }
      if (
        !VALID_TARGET_CLASSES.includes(
          targetClass as (typeof VALID_TARGET_CLASSES)[number],
        )
      ) {
        return apiError(request, {
          code: "VALIDATION",
          message: `targetClass must be one of: ${VALID_TARGET_CLASSES.join(", ")}`,
          status: 400,
        });
      }

      // Verify ownership + get classification
      // D-028: the owner's reach, plus the technician assigned to the job.
      const tenancy = await assertInspectionAssignedWrite(session, inspectionId);
      if (!tenancy.ok) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Inspection not found",
          status: 404,
        });
      }
      const inspection = await prisma.inspection.findFirst({
        where: tenancy.data.inspectionManyWhere,
        select: { id: true },
      });
      if (!inspection) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Inspection not found",
          status: 404,
        });
      }

      // Use create-and-catch instead of findUnique+create to eliminate the TOCTOU
      // race where two simultaneous POST requests both read null and both attempt create.
      let record;
      try {
        // D-028: re-check the caller's reach inside the write, so a
        // reassignment between the check and the write changes 0 rows.
        record = await writeWithinInspectionScope(
          tenancy.data.inspectionManyWhere,
          { updatedAt: new Date() },
          (tx) =>
            tx.dryingGoalRecord.create({
              data: {
                inspectionId,
                targetCategory,
                targetClass,
                materialTargets: buildMaterialTargets(),
                goalAchieved: false,
                iicrcReference: DRYING_GOAL_BASIS_RECORD,
              },
            }),
        );
      } catch (err: any) {
        if (err.code === "P2002") {
          return apiError(request, {
            code: "CONFLICT",
            message:
              "Drying goal already initialised for this inspection. Use PUT to evaluate.",
            status: 409,
          });
        }
        throw err;
      }
      if (!record) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Inspection not found",
          status: 404,
        });
      }

      void notifyClientDryingChange(inspectionId);

      return NextResponse.json({
        dryingGoal: record,
        message:
          "Drying goal initialised. POST moisture readings then PUT to evaluate.",
      });
    } catch (error) {
      return fromException(request, error, { stage: "drying-goal-post" });
    }
  });
}

export async function PUT(request: NextRequest, { params }: RouteParams) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    const { id: inspectionId } = await params;
    const body = await request.json().catch(() => ({}));
    // A truthy `signedOffBy` asks for sign-off. The signatory recorded is
    // always the signed-in user, never a name from the request body.
    const signOffRequested = Boolean((body as { signedOffBy?: unknown }).signedOffBy);

    // Verify ownership
    // D-028: the owner's reach, plus the technician assigned to the job.
    const tenancy = await assertInspectionAssignedWrite(session, inspectionId);
    if (!tenancy.ok) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      });
    }
    const inspection = await prisma.inspection.findFirst({
      where: tenancy.data.inspectionManyWhere,
      include: {
        moistureReadings: {
          select: {
            id: true,
            location: true,
            surfaceType: true,
            moistureLevel: true,
            isBaseline: true,
            isMonitoringPoint: true,
            unit: true,
            invalidatedAt: true,
            recordedAt: true,
            createdAt: true,
          },
        },
      },
    });
    if (!inspection) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      });
    }

    const record = await (prisma as any).dryingGoalRecord.findUnique({
      where: { inspectionId },
    });
    if (!record) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "No drying goal initialised. POST /drying-goal first.",
        status: 404,
      });
    }

    if (record.goalAchieved) {
      // Retrospective sign-off: a goal achieved without sign-off would
      // otherwise block Close Job forever (close readiness requires it).
      // Sign-off is a certification, so the same rule as certifying applies:
      // the owner's reach only, not the assigned technician (D-028). The
      // write is scoped and conditional, so the first signatory wins.
      if (signOffRequested && !record.signedOffBy) {
        if (tenancy.data.viaAssignment) {
          return apiError(request, {
            code: "FORBIDDEN",
            message: "The job owner or a manager signs off the drying goal.",
            status: 403,
          });
        }
        const wetMessage = (now: CurrentDryness) =>
          now.readingsChecked === 0
            ? "There are no current moisture readings, so drying can't be signed off. Record a reading first."
            : `${now.failing.length} current reading${now.failing.length === 1 ? " is" : "s are"} above the drying goal, so drying can't be signed off. Take new readings once it's dry.`;
        const signedAt = new Date();
        const signed = await writeWithinInspectionScope(
          tenancy.data.inspectionManyWhere,
          { updatedAt: signedAt },
          async (tx) => {
            // The scoped updatedAt write takes NO KEY UPDATE, compatible
            // with the KEY SHARE lock every MoistureReading insert takes
            // via its inspectionId foreign key. Upgrade to FOR UPDATE so
            // even direct inserts (capture, evidence, live teacher) wait.
            await tx.$executeRaw`SELECT "id" FROM "Inspection" WHERE "id" = ${inspectionId} FOR UPDATE`;
            // Protect existing evidence from edits and invalidations too.
            // Read separately after any wait for a fresh committed snapshot.
            await tx.$executeRaw`
              SELECT "id" FROM "MoistureReading"
              WHERE "inspectionId" = ${inspectionId} AND "invalidatedAt" IS NULL
              FOR SHARE
            `;
            const readings = await tx.moistureReading.findMany({
              where: { inspectionId, invalidatedAt: null },
              select: DRYNESS_READING_SELECT,
            });
            const now = currentDryness(readings, record.materialTargets);
            if (!now.dry) return { wet: now } as const;
            const claimed = await tx.dryingGoalRecord.updateMany({
              where: { inspectionId, goalAchieved: true, signedOffBy: null },
              data: { signedOffBy: session.user.id, signedOffAt: signedAt },
            });
            return claimed.count > 0 ? ({ wet: null } as const) : null;
          },
        );
        if (signed?.wet) {
          return apiError(request, {
            code: "CONFLICT",
            message: wetMessage(signed.wet),
            status: 409,
          });
        }
        if (signed) {
          return NextResponse.json({
            status: "ACHIEVED",
            goalAchievedAt: record.goalAchievedAt,
            totalDryingDays: record.totalDryingDays,
            signedOffAt: signedAt,
            message: "Drying Goal: ACHIEVED — signed off",
          });
        }
        // Nothing was written: someone else signed first, or the job moved
        // out of reach. Never report a sign-off that did not happen.
        return apiError(request, {
          code: "CONFLICT",
          message: "Drying wasn't signed off: the job changed. Refresh and try again.",
          status: 409,
        });
      }
      return NextResponse.json({
        status: "ACHIEVED",
        goalAchievedAt: record.goalAchievedAt,
        totalDryingDays: record.totalDryingDays,
        message: `Drying Goal: ACHIEVED — certified ${record.goalAchievedAt?.toISOString()}`,
      });
    }

    const materialTargets = record.materialTargets as Record<string, number>;
    const readings = latestMonitoringReadingsForDryingGoal(
      inspection.moistureReadings,
    );

    if (readings.length === 0) {
      return NextResponse.json({
        status: "IN_PROGRESS",
        message: "No moisture readings recorded yet.",
        readingsChecked: 0,
        failingReadings: [],
      });
    }

    // Reference reading (unaffected like material, same building) first;
    // the stored guide snapshot only where no reference exists.
    const references = pickReferenceReadings(inspection.moistureReadings);
    const evaluation = evaluateDryingGoal(readings, materialTargets, references);
    const failingReadings = evaluation.failing;
    const readingSnapshot = evaluation.snapshot;

    if (failingReadings.length > 0) {
      return NextResponse.json({
        status: "IN_PROGRESS",
        message: dryingGoalProgressMessage(failingReadings.length),
        readingsChecked: readings.length,
        failingReadings,
        goalBases: evaluation.bases,
      });
    }

    // ALL readings are at or below target. Marking the goal ACHIEVED is a
    // certification that goes into the report, so it stays with the owner's
    // reach: the assigned technician may record readings and evaluate, but
    // not certify (D-028).
    if (tenancy.data.viaAssignment) {
      return apiError(request, {
        code: "FORBIDDEN",
        message:
          "All readings are at target. The job owner or a manager certifies the drying goal.",
        status: 403,
      });
    }

    // Goal achieved.
    const now = new Date();
    const startedAt = record.startedAt;
    const dryingMs = now.getTime() - startedAt.getTime();
    const totalDryingDays = Math.ceil(dryingMs / (1000 * 60 * 60 * 24));

    // Scoped and conditional: a reassignment, or a concurrent certify, between
    // the read above and this write changes 0 rows.
    const updated = await writeWithinInspectionScope(
      tenancy.data.inspectionManyWhere,
      { updatedAt: now },
      async (tx) => {
        const claimed = await tx.dryingGoalRecord.updateMany({
          where: { inspectionId, goalAchieved: false },
          data: {
            goalAchieved: true,
            goalAchievedAt: now,
            totalDryingDays,
            finalReadingsSnapshot: readingSnapshot as unknown as Prisma.InputJsonValue,
            signedOffBy: signOffRequested ? session.user.id : null,
            signedOffAt: signOffRequested ? now : null,
          },
        });
        if (claimed.count === 0) return null;
        return tx.dryingGoalRecord.findUnique({ where: { inspectionId } });
      },
    );
    if (!updated) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Drying goal not found or already certified",
        status: 404,
      });
    }

    void notifyClientDryingChange(inspectionId);

    return NextResponse.json({
      status: "ACHIEVED",
      goalAchievedAt: updated.goalAchievedAt,
      totalDryingDays: updated.totalDryingDays,
      readingsChecked: readings.length,
      goalBases: evaluation.bases,
      signedOffBy: updated.signedOffBy,
      // Plain statement of the basis; never names a standard (RA-8508).
      certificate: dryingGoalCertificate(
        updated.goalAchievedAt?.toISOString(),
        totalDryingDays,
        evaluation.bases,
      ),
      message: dryingGoalAchievedMessage(
        readings.length,
        totalDryingDays,
        evaluation.bases,
      ),
    });
  } catch (error) {
    return fromException(request, error, { stage: "drying-goal-put" });
  }
}
