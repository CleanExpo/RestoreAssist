/**
 * Return-visit round: is a point dry, and when does a stopped point reopen.
 *
 * "Dry, monitoring stopped" holds only while the point's newest valid reading
 * meets its drying goal. Two things can end that: the reading is invalidated,
 * or the goal moves (a reference reading is added, corrected or invalidated).
 * A stopped point that no longer meets its goal blocks the drying certificate,
 * so it must come back into the round to be read again.
 *
 * Every function here runs inside a transaction holding the job lock.
 */
import type { Prisma } from "@prisma/client";
import { CURRENT_DRYING_READING_SELECT } from "@/lib/moisture/current-drying";
import { evaluateDryingGoal, pickReferenceReadings, type MonitoredReading } from "@/lib/iicrc-dry-standards";

/** Judges one reading as certification does: the job's reference readings, then the stored targets. */
export async function loadDryingJudge(tx: Prisma.TransactionClient, inspectionId: string) {
  const [baselines, record] = await Promise.all([
    tx.moistureReading.findMany({
      where: { inspectionId, isBaseline: true, invalidatedAt: null },
      select: CURRENT_DRYING_READING_SELECT,
    }),
    tx.dryingGoalRecord.findUnique({ where: { inspectionId }, select: { materialTargets: true } }),
  ]);
  const targets = (record?.materialTargets as Record<string, number> | null) ?? {};
  const references = pickReferenceReadings(baselines);
  /** The gap above the goal, or undefined when the reading meets it. */
  return (reading: MonitoredReading) => evaluateDryingGoal([reading], targets, references).failing[0];
}

/** The point's newest reading that still counts, whichever visit took it. */
export function newestValidReading(tx: Prisma.TransactionClient, inspectionId: string, pointId: string) {
  return tx.moistureReading.findFirst({
    where: { inspectionId, pointId, invalidatedAt: null },
    orderBy: [{ recordedAt: "desc" }, { id: "desc" }],
    select: { location: true, surfaceType: true, moistureLevel: true, unit: true },
  });
}

/** Called after a reading is invalidated: reopens its point if what remains is not dry. */
export async function reopenPointAfterInvalidation(
  tx: Prisma.TransactionClient,
  inspectionId: string,
  readingId: string,
  userId: string,
  now: Date,
) {
  const reading = await tx.moistureReading.findFirst({
    where: { id: readingId, inspectionId },
    select: { pointId: true },
  });
  const pointId = reading?.pointId;
  if (!pointId) return;

  // Invalidating an older reading changes nothing while the newest is dry.
  const newest = await newestValidReading(tx, inspectionId, pointId);
  if (newest && !(await loadDryingJudge(tx, inspectionId))(newest)) return;

  const reopened = await tx.moisturePoint.updateMany({
    where: { id: pointId, inspectionId, status: "STOPPED" },
    data: { status: "ACTIVE", closedInVisitId: null },
  });
  if (!reopened.count) return;

  await tx.siteVisitPointOutcome.updateMany({
    where: { pointId, outcome: "DRY_STOPPED", clearedAt: null, siteVisit: { submittedAt: null } },
    data: { clearedAt: now },
  });
  await tx.auditLog.create({
    data: {
      inspectionId,
      action: "Monitoring point reopened: its reading was invalidated",
      entityType: "MoisturePoint",
      entityId: pointId,
      userId,
      changes: JSON.stringify({ readingId }),
    },
  });
}

/**
 * Called when a visit starts: every stopped point that no longer meets its
 * goal returns to the round, so the visit asks for a new reading. One check
 * here covers every way a goal can move, and no writer has to remember it.
 * The visit that stopped the point keeps its recorded reason.
 */
export async function reopenStoppedPointsAboveGoal(
  tx: Prisma.TransactionClient,
  inspectionId: string,
  userId: string,
) {
  const stopped = await tx.moisturePoint.findMany({
    where: { inspectionId, status: "STOPPED" },
    select: { id: true },
  });
  if (stopped.length === 0) return;
  const judge = await loadDryingJudge(tx, inspectionId);
  for (const { id } of stopped) {
    const newest = await newestValidReading(tx, inspectionId, id);
    if (newest && !judge(newest)) continue;
    await tx.moisturePoint.update({ where: { id }, data: { status: "ACTIVE", closedInVisitId: null } });
    await tx.auditLog.create({
      data: {
        inspectionId,
        action: "Monitoring point reopened: above its drying goal",
        entityType: "MoisturePoint",
        entityId: id,
        userId,
        changes: JSON.stringify({ reason: "visit started" }),
      },
    });
  }
}
