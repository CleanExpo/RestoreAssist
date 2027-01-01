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
import type { Prisma } from "@prisma/client";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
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
  isProgressReading,
} from "@/lib/iicrc-dry-standards";
import { resolveTimeZone } from "@/lib/calendar/zoned-time";
import { computeTargetCurve } from "@/lib/drying/target-curve";
import {
  INACTIVE_INSPECTION_STATUSES,
  isActiveInspectionStatus,
} from "@/lib/inspections/active-status";
import { FINISHED_JOB_CODE, FINISHED_JOB_STATUS } from "@/lib/inspections/finished-job";
import { withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import {
  READINGS_CHANGED_SINCE_MET,
  READINGS_CHANGED_WHILE_SIGNING,
  SIGN_OFF_UNPROVEN,
  attestedReadings,
  evidenceVersion,
  holdDryingReadings,
  judgeAsSigned,
  judgeDrying,
  loadDryingEvidence,
  signOffCovers,
  signOffLapsedBecause,
  signOffRecord,
  type DryingJudgement,
  type MeasuredAgain,
  isMoisture,
} from "@/lib/drying-goal/evidence";

// Guide snapshot stored on the record at POST. At evaluation time a job's
// reference reading for the material always wins over this snapshot.
function buildMaterialTargets(): Record<string, number> {
  const targets: Record<string, number> = {};
  for (const std of MOISTURE_GUIDE_VALUES) {
    targets[std.material] = std.dryThreshold;
  }
  return targets;
}

/** The answer for a goal that is not met: nothing recorded, and what is outstanding. */
function notMetResponse(judged: DryingJudgement) {
  return NextResponse.json({
    status: "IN_PROGRESS",
    message: judged.outstanding.join(" "),
    readingsChecked: judged.points.length,
    failingReadings: judged.above.map(({ row, goal }) => ({
      location: row.location,
      surfaceType: row.surfaceType,
      moistureLevel: row.moistureLevel,
      target: goal!.target,
      basis: goal!.basis,
      gap: parseFloat((row.moistureLevel - goal!.target).toFixed(2)),
    })),
    // Names the readings this answer is about, so the screen can drop it when
    // they change.
    evidenceVersion: evidenceVersion(judged),
    goalBases: judged.bases,
    unreadPoints: judged.unreadPoints.map(({ id, room, position }) => ({ id, room, position })),
  });
}

const isObject = (body: unknown): body is Record<string, unknown> =>
  typeof body === "object" && body !== null && !Array.isArray(body);

const isAnswers = (value: unknown): value is MeasuredAgain =>
  isObject(value) && Object.values(value).every((id) => typeof id === "string");

const notAnObject = (request: NextRequest) =>
  apiError(request, {
    code: "VALIDATION",
    message: "The request body must be a JSON object",
    status: 400,
  });

/** Refuses a sign-off from inside its transaction, so the job is left untouched. */
class SignOffRefused extends Error {
  /** Null when another sign-off got there first. */
  constructor(readonly judged: DryingJudgement | null) {
    super("Drying sign-off refused");
  }
}

const jobFinished = (request: NextRequest) =>
  apiError(request, {
    code: FINISHED_JOB_CODE,
    message: "This job has ended, so its drying record can't be changed.",
    status: FINISHED_JOB_STATUS,
  });

/** The write's own scope, narrowed so a job closed a moment ago is left alone too. */
const whileActive = (scope: Prisma.InspectionWhereInput): Prisma.InspectionWhereInput => ({
  AND: [scope, { status: { notIn: [...INACTIVE_INSPECTION_STATUSES] } }],
});

/**
 * The scoped write changed nothing: the job ended while this was being sent, or
 * the caller no longer reaches it. Only someone who still does is told which.
 */
async function writeRefused(
  request: NextRequest,
  scope: Prisma.InspectionWhereInput,
  message: string,
) {
  const job = await prisma.inspection.findFirst({ where: scope, select: { status: true } });
  return job && !isActiveInspectionStatus(job.status)
    ? jobFinished(request)
    : apiError(request, { code: "NOT_FOUND", message, status: 404 });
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

    let current = null;

    if (record) {
      // RA-8804: a sign-off covers the readings it was made on. The screen
      // asks for a new one when they have changed since.
      const judged = judgeAsSigned(
        await loadDryingEvidence(prisma, inspectionId),
        record.materialTargets,
        record.finalReadingsSnapshot,
      );
      const job = await prisma.inspection.findUnique({
        where: { id: inspectionId },
        select: { user: { select: { organization: { select: { timezone: true } } } } },
      });
      current = {
        signOffCurrent: Boolean(
          record.signedOffBy && signOffCovers(record.finalReadingsSnapshot, judged),
        ),
        signOffUnproven: Boolean(
          record.signedOffBy &&
            signOffLapsedBecause(record.finalReadingsSnapshot) === SIGN_OFF_UNPROVEN,
        ),
        timeZone: resolveTimeZone(job?.user?.organization?.timezone),
        evidenceVersion: evidenceVersion(judged),
        evidence: attestedReadings(judged),
        outstanding: judged.outstanding,
      };

      // Read the highest initial moisture reading for this inspection (if any)
      const readings = judged.evidence.rows.filter((r) => isMoisture(r) && isProgressReading(r) && r.point?.status !== "REMOVED");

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
      dryingGoal: record && { ...record, ...current },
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
      let body: unknown;
      try {
        body = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid JSON body",
          status: 400,
        });
      }
      if (!isObject(body)) return notAnObject(request);
      const { targetCategory, targetClass } = body as unknown as {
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
        select: { id: true, status: true },
      });
      if (!inspection) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Inspection not found",
          status: 404,
        });
      }
      if (!isActiveInspectionStatus(inspection.status)) return jobFinished(request);

      // Use create-and-catch instead of findUnique+create to eliminate the TOCTOU
      // race where two simultaneous POST requests both read null and both attempt create.
      let record;
      try {
        // D-028: re-check the caller's reach inside the write, so a
        // reassignment between the check and the write changes 0 rows.
        record = await writeWithinInspectionScope(
          whileActive(tenancy.data.inspectionManyWhere),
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
        return writeRefused(request, tenancy.data.inspectionManyWhere, "Inspection not found");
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
    let body: unknown;
    try {
      body = JSON.parse((await request.text()) || "{}");
    } catch {
      return apiError(request, {
        code: "VALIDATION",
        message: "Invalid JSON body",
        status: 400,
      });
    }
    if (!isObject(body)) return notAnObject(request);
    // `signedOffBy: true` asks for sign-off; older callers send a name instead.
    // The signatory recorded is always the signed-in user, never that name.
    const { signedOffBy, evidenceVersion: shownVersion, measuredAgain = null } = body;
    const valid =
      (signedOffBy == null || typeof signedOffBy === "boolean" || typeof signedOffBy === "string") &&
      (shownVersion == null || typeof shownVersion === "string") &&
      (measuredAgain === null || isAnswers(measuredAgain));
    if (!valid) {
      return apiError(request, {
        code: "VALIDATION",
        message:
          "signedOffBy must be true, evidenceVersion must be text, and measuredAgain must name readings",
        status: 400,
      });
    }
    const named = typeof signedOffBy === "string" ? signedOffBy.trim() : "";
    const signOffRequested =
      signedOffBy === true || (named !== "" && !/^(false|no|0|null|undefined)$/i.test(named));

    // Nobody signs without saying which readings they were shown.
    if (signOffRequested && !shownVersion) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Open the drying goal and check the latest readings, then sign off.",
        status: 400,
      });
    }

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
      select: { id: true, status: true },
    });
    if (!inspection) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      });
    }

    if (!isActiveInspectionStatus(inspection.status)) return jobFinished(request);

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

    type Evidence = Awaited<ReturnType<typeof loadDryingEvidence>>;
    const asSigned = (evidence: Evidence) =>
      judgeAsSigned(evidence, record.materialTargets, record.finalReadingsSnapshot);
    // A sign-off needs its own answers: one sent without any never reuses the
    // answers from an earlier signature. A plain check keeps the signed ones.
    const judge = (evidence: Evidence) =>
      measuredAgain === null && !signOffRequested
        ? asSigned(evidence)
        : judgeDrying(evidence, record.materialTargets, measuredAgain ?? {});
    const seen = await loadDryingEvidence(prisma, inspectionId);
    const firstLook = judge(seen);
    const unchanged = signOffCovers(record.finalReadingsSnapshot, asSigned(seen));
    // Nothing to do when the goal was met on these same readings, unless it
    // still lacks the sign-off this request asks for.
    if (record.goalAchieved && unchanged && (record.signedOffBy || !signOffRequested)) {
      return NextResponse.json({
        status: "ACHIEVED",
        goalAchievedAt: record.goalAchievedAt,
        totalDryingDays: record.totalDryingDays,
        message: record.signedOffBy
          ? `Drying certified and signed off ${record.signedOffAt?.toISOString()}. The goal was met ${record.goalAchievedAt?.toISOString()}.`
          : `Drying goal met ${record.goalAchievedAt?.toISOString()}. It still needs a sign-off.`,
      });
    }
    if (!firstLook.met) return notMetResponse(firstLook);
    // A plain check must never replace a recorded sign-off with an unsigned one.
    if (record.goalAchieved && !signOffRequested) {
      return notMetResponse({
        ...firstLook,
        outstanding: [record.signedOffBy ? signOffLapsedBecause(record.finalReadingsSnapshot) : READINGS_CHANGED_SINCE_MET],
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
    const daysToNow = Math.ceil(dryingMs / (1000 * 60 * 60 * 24));

    // Scoped and conditional: a reassignment, or a concurrent certify, between
    // the read above and this write changes 0 rows. The readings are held and
    // judged again here, so a wet reading saved since the first look still
    // stops the certification.
    const outcome = await writeWithinInspectionScope(
      whileActive(tenancy.data.inspectionManyWhere),
      { updatedAt: now },
      async (tx) => {
        const judged = judge(await loadDryingEvidence(tx as unknown as typeof prisma, inspectionId));
        if (!judged.met) throw new SignOffRefused(judged);
        // Dry, but not the readings the signer was shown.
        if (evidenceVersion(judged) !== (shownVersion ?? evidenceVersion(firstLook))) {
          throw new SignOffRefused({ ...judged, outstanding: [READINGS_CHANGED_WHILE_SIGNING] });
        }
        const claimed = await tx.dryingGoalRecord.updateMany({
          where: {
            inspectionId,
            goalAchieved: record.goalAchieved,
            signedOffAt: record.signedOffAt,
          },
          data: {
            goalAchieved: true,
            // Signing a goal already met on these same readings keeps the date
            // it was met. Changed readings are a new certification.
            ...(record.goalAchieved && signOffCovers(record.finalReadingsSnapshot, asSigned(judged.evidence))
              ? {}
              : { goalAchievedAt: now, totalDryingDays: daysToNow }),
            finalReadingsSnapshot: signOffRecord(judged),
            signedOffBy: signOffRequested ? session.user.id : null,
            signedOffAt: signOffRequested ? now : null,
          },
        });
        // Someone else's sign-off won, so undo the touch on the job as well.
        if (claimed.count === 0) throw new SignOffRefused(null);
        if (record.goalAchieved) {
          // The earlier certification stays on the job's history.
          await tx.auditLog.create({
            data: {
              inspectionId,
              action: record.signedOffBy ? "Drying goal signed off again" : "Drying goal signed off",
              entityType: "DryingGoalRecord",
              entityId: record.id,
              userId: session.user.id,
              previousValue: JSON.stringify({
                goalAchievedAt: record.goalAchievedAt,
                totalDryingDays: record.totalDryingDays,
                signedOffBy: record.signedOffBy,
                signedOffAt: record.signedOffAt,
                finalReadingsSnapshot: record.finalReadingsSnapshot,
              }),
            },
          });
        }
        const certified = await tx.dryingGoalRecord.findUnique({ where: { inspectionId } });
        return certified && { judged, record: certified };
      },
      { lockFirst: (tx) => holdDryingReadings(tx, inspectionId) },
    ).catch((error: unknown) => {
      if (error instanceof SignOffRefused) return error;
      throw error;
    });
    const gone = "Drying goal not found or already certified";
    if (outcome instanceof SignOffRefused && outcome.judged) return notMetResponse(outcome.judged);
    if (outcome instanceof SignOffRefused) {
      return apiError(request, { code: "NOT_FOUND", message: gone, status: 404 });
    }
    if (!outcome?.record) return writeRefused(request, tenancy.data.inspectionManyWhere, gone);

    const { record: updated } = outcome;
    const { points, bases } = outcome.judged;
    const totalDryingDays = updated.totalDryingDays ?? daysToNow;
    const measuredAgainCount = points.filter((p) => p.status === "measured-again").length;

    void notifyClientDryingChange(inspectionId);

    return NextResponse.json({
      status: "ACHIEVED",
      goalAchievedAt: updated.goalAchievedAt,
      totalDryingDays: updated.totalDryingDays,
      readingsChecked: points.length,
      goalBases: bases,
      signedOffBy: updated.signedOffBy,
      // Plain statement of the basis; never names a standard (RA-8508).
      // Null until someone signs: met is not certified (RA-8804).
      certificate:
        updated.signedOffBy &&
        dryingGoalCertificate(
          updated.goalAchievedAt?.toISOString(),
          totalDryingDays,
          bases,
        ),
      message:
        dryingGoalAchievedMessage(points.length - measuredAgainCount, totalDryingDays, bases) +
        (measuredAgainCount > 0
          ? ` ${measuredAgainCount} earlier reading(s) above goal were measured again.`
          : ""),
    });
  } catch (error) {
    return fromException(request, error, { stage: "drying-goal-put" });
  }
}
