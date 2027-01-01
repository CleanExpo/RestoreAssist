/**
 * Return-visit round — reads and writes for monitoring points on a visit.
 *
 * Every write runs under the job's row lock (underJobLock) on an open visit
 * (openVisitInTx refuses a submitted one), so nothing lands between the
 * submit check and the submit. The rules live in ./visit-round.ts.
 *
 * Before submit, a reading on a point is edited in place. After submit the
 * visit is read-only; a later correction uses the reading invalidation flow
 * (the original stays, D-003).
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { createMoistureReadingInTransaction } from "@/lib/capture/moisture-reading-writer";
import { completeIdempotentSuccessInTransaction } from "@/lib/idempotency";
import { loadDryingJudge, newestValidReading, reopenStoppedPoint, stoppedPointsAboveGoal } from "./reopen-point";
import { canonicalRoomName, plainRoomName } from "@/lib/moisture/point-area";
import { underJobLock, openVisitInTx, VisitRefusal } from "./visit-writes";
import {
  POINT_OUTCOME_LABEL,
  STATUS_AFTER_OUTCOME,
  evaluateVisitRound,
  pointLabel,
  pointsDueOnVisit,
  stoppedEarlier,
  roundOnSubmittedVisit,
  type NewPoint,
  type PointOutcome,
} from "./visit-round";

const SUBMITTED = "This visit has been submitted and can no longer be changed.";
const POINT_SELECT = {
  id: true,
  room: true,
  position: true,
  material: true,
  status: true,
  closedInVisitId: true,
  sketchRoomId: true,
} as const;

type Scope = Prisma.InspectionWhereInput;

/**
 * The point, if it belongs to this job and is measured on this visit. One that
 * an earlier visit stopped and that is now above its goal is reopened first.
 */
async function duePointInTx(
  tx: Prisma.TransactionClient,
  inspectionId: string,
  visit: { id: string; visitNumber: number },
  pointId: string,
  userId: string,
) {
  const point = await tx.moisturePoint.findFirst({ where: { id: pointId, inspectionId }, select: POINT_SELECT });
  if (!point) throw new VisitRefusal(404, "NOT_FOUND", "Monitoring point not found");
  if ((await stoppedPointsAboveGoal(tx, inspectionId, stoppedEarlier([point], visit.id))).has(pointId)) {
    await reopenStoppedPoint(tx, { inspectionId, pointId, userId, visitNumber: visit.visitNumber });
    return { ...point, status: "ACTIVE" as const, closedInVisitId: null };
  }
  if (pointsDueOnVisit([point], visit.id).length === 0) {
    throw new VisitRefusal(409, "CONFLICT", `${pointLabel(point)} is no longer being measured.`);
  }
  return point;
}

const audit = (
  tx: Prisma.TransactionClient,
  inspectionId: string,
  userId: string,
  action: string,
  entityType: string,
  entityId: string,
  changes: Record<string, unknown>,
) => tx.auditLog.create({ data: { inspectionId, action, entityType, entityId, userId, changes: JSON.stringify(changes) } });

/** The Idempotency-Key request this write answers, completed in its transaction. */
export interface IdempotentRequest {
  key: string;
  method: string;
  path: string;
  rawBody: string;
}

/**
 * Complete the cached answer for a keyed request in the write's own
 * transaction. A resend then gets that answer and never runs the write again,
 * so a late retry cannot put back a value that was corrected after it.
 */
async function completeKeyed(
  tx: Prisma.TransactionClient,
  userId: string,
  request: IdempotentRequest | null | undefined,
  value: unknown,
  responseStatus: number,
) {
  if (!request) return;
  const completed = await completeIdempotentSuccessInTransaction({
    tx,
    scope: userId,
    ...request,
    responseBody: JSON.stringify({ data: value }),
    responseStatus,
  });
  // The key was taken over or expired: undo the write rather than risk two.
  if (!completed) {
    throw new VisitRefusal(409, "CONFLICT", "This request was already handled. Reload the round.");
  }
}

/**
 * Add a monitoring point on an open visit, with an optional first reading.
 * With an Idempotency-Key, the cached answer is completed in the same
 * transaction, so a resend can never add a second point.
 */
export function addPoint(
  scope: Scope,
  args: {
    inspectionId: string;
    visitId: string;
    userId: string;
    data: NewPoint;
    now: Date;
    idempotency?: IdempotentRequest | null;
  },
) {
  const { inspectionId, visitId, userId, data } = args;
  return underJobLock(scope, args.now, inspectionId, async (tx) => {
    const visit = await openVisitInTx(tx, inspectionId, visitId, SUBMITTED);
    if (data.sketchRoomId) {
      const room = await tx.sketchRoom.findFirst({
        where: { id: data.sketchRoomId, detachedAt: null, sketch: { inspectionId } },
        select: { name: true },
      });
      if (!room) throw new VisitRefusal(422, "VALIDATION", "The selected room does not belong to this job.");
      // The drawn room decides a reading's area, so it must be the room named.
      if (canonicalRoomName(room.name) !== canonicalRoomName(data.room)) {
        throw new VisitRefusal(422, "VALIDATION", `The drawn room is ${plainRoomName(room.name)}, not ${data.room}. Choose the matching room.`);
      }
    }
    // Named as the job's own area where it is one, so "hallway" is stored as
    // "Hallway". Any other room is kept as typed.
    const areas = await tx.affectedArea.findMany({
      where: { inspectionId },
      select: { roomZoneId: true },
      orderBy: { createdAt: "asc" },
      take: 1000,
    });
    const area = areas.find((a) => canonicalRoomName(a.roomZoneId) === canonicalRoomName(data.room));
    const point = await tx.moisturePoint.create({
      data: {
        inspectionId,
        room: area ? plainRoomName(area.roomZoneId) : data.room,
        position: data.position,
        material: data.material,
        sketchRoomId: data.sketchRoomId,
        createdInVisitId: visit.id,
        createdById: userId,
      },
      select: { id: true, room: true, position: true, material: true, status: true, sketchRoomId: true },
    });
    await audit(tx, inspectionId, userId, "Monitoring point added", "MoisturePoint", point.id, {
      visitNumber: visit.visitNumber,
    });
    let readingId: string | null = null;
    if (data.moistureLevel !== null) {
      const reading = await createMoistureReadingInTransaction(tx, {
        inspectionId,
        userId,
        data: readingData(inspectionId, point, visit.id, data.moistureLevel),
        idempotency: null,
      });
      readingId = reading.id;
    }
    const value = { point, readingId };
    await completeKeyed(tx, userId, args.idempotency, value, 201);
    return value;
  });
}

function readingData(
  inspectionId: string,
  point: { id: string; room: string; position: string | null; material: string; sketchRoomId: string | null },
  siteVisitId: string,
  moistureLevel: number,
): Record<string, unknown> {
  return {
    inspectionId,
    location: pointLabel(point).slice(0, 200),
    surfaceType: point.material.slice(0, 100),
    moistureLevel,
    depth: "Surface",
    source: "manual",
    isMonitoringPoint: true,
    pointId: point.id,
    siteVisitId,
    // The drawn room travels with the reading, as a sketch pin's does.
    sketchRoomId: point.sketchRoomId,
  };
}

/**
 * Save today's reading on a point. A second save on the same visit (before
 * submit) changes it. A reading replaces "No access today" for this visit.
 */
export function saveReading(
  scope: Scope,
  args: { inspectionId: string; visitId: string; pointId: string; userId: string; moistureLevel: number; now: Date; idempotency?: IdempotentRequest | null },
) {
  const { inspectionId, visitId, pointId, userId, moistureLevel } = args;
  return underJobLock(scope, args.now, inspectionId, async (tx) => {
    const visit = await openVisitInTx(tx, inspectionId, visitId, SUBMITTED);
    const point = await duePointInTx(tx, inspectionId, visit, pointId, userId);
    // A removed point is left out of the drying check, so a reading on it
    // would be recorded and then ignored.
    if (point.status === "REMOVED") {
      throw new VisitRefusal(409, "CONFLICT", `${pointLabel(point)} is marked material removed. Undo that before taking a reading.`);
    }

    // D-028: never delete a recorded reason. A reading supersedes "No access
    // today": the reason is marked cleared and stays on record.
    const superseded = await tx.siteVisitPointOutcome.updateMany({
      where: { siteVisitId: visit.id, pointId, outcome: "NO_ACCESS", clearedAt: null },
      data: { clearedAt: args.now },
    });
    if (superseded.count > 0) {
      await audit(tx, inspectionId, userId, "No access today replaced by a reading", "MoisturePoint", pointId, {
        visitNumber: visit.visitNumber,
      });
    }

    const existing = await tx.moistureReading.findFirst({
      where: { inspectionId, pointId, siteVisitId: visit.id, invalidatedAt: null },
      select: { id: true, location: true, surfaceType: true, moistureLevel: true, unit: true },
    });
    const changed = existing?.moistureLevel !== moistureLevel;
    if (existing) {
      if (changed) {
        // Only while still valid: an invalidation that commits first wins,
        // and the technician is asked to take the reading again.
        const edited = await tx.moistureReading.updateMany({
          where: { id: existing.id, invalidatedAt: null },
          data: { moistureLevel },
        });
        if (edited.count !== 1) {
          throw new VisitRefusal(409, "CONFLICT", "That reading was just marked invalid. Take the reading again.");
        }
        await audit(tx, inspectionId, userId, "Moisture reading changed", "MoistureReading", existing.id, {
          from: existing.moistureLevel,
          to: moistureLevel,
          visitNumber: visit.visitNumber,
        });
      }
    }
    const reading = existing ?? await createMoistureReadingInTransaction(tx, {
      inspectionId,
      userId,
      data: readingData(inspectionId, point, visit.id, moistureLevel),
      idempotency: null,
    });
    if (point.status === "STOPPED" && point.closedInVisitId === visit.id) {
      const judge = await loadDryingJudge(tx, inspectionId);
      const gap = judge(pointId);
      if (gap) {
        await tx.moisturePoint.update({
          where: { id: pointId },
          data: { status: "ACTIVE", closedInVisitId: null },
        });
        await tx.siteVisitPointOutcome.updateMany({
          where: { siteVisitId: visit.id, pointId, outcome: "DRY_STOPPED", clearedAt: null },
          data: { clearedAt: args.now },
        });
        await audit(tx, inspectionId, userId, "Monitoring point reopened above drying goal", "MoisturePoint", pointId, {
          visitNumber: visit.visitNumber, readingId: reading.id, moistureLevel, target: gap.target,
        });
      }
    }
    const value = { readingId: reading.id as string, moistureLevel, changed };
    await completeKeyed(tx, userId, args.idempotency, value, 200);
    return value;
  });
}

/** Record why a point has no reading today. Material removed and dry close it. */
export function setPointOutcome(
  scope: Scope,
  args: { inspectionId: string; visitId: string; pointId: string; userId: string; outcome: PointOutcome; now: Date; idempotency?: IdempotentRequest | null },
) {
  const { inspectionId, visitId, pointId, userId, outcome } = args;
  return underJobLock(scope, args.now, inspectionId, async (tx) => {
    const visit = await openVisitInTx(tx, inspectionId, visitId, SUBMITTED);
    const point = await duePointInTx(tx, inspectionId, visit, pointId, userId);
    if (outcome === "NO_ACCESS") {
      const read = await tx.moistureReading.count({
        where: { inspectionId, pointId, siteVisitId: visit.id, invalidatedAt: null },
      });
      if (read > 0) {
        throw new VisitRefusal(409, "CONFLICT", `${pointLabel(point)} already has a reading today.`);
      }
    }
    if (outcome === "DRY_STOPPED") await assertPointIsDry(tx, inspectionId, pointId, pointLabel(point));
    await tx.siteVisitPointOutcome.upsert({
      where: { siteVisitId_pointId: { siteVisitId: visit.id, pointId } },
      create: { siteVisitId: visit.id, pointId, outcome, recordedById: userId },
      update: { outcome, recordedById: userId, clearedAt: null },
    });
    const status = STATUS_AFTER_OUTCOME[outcome];
    await tx.moisturePoint.update({
      where: { id: pointId },
      data: { status, closedInVisitId: status === "ACTIVE" ? null : visit.id },
    });
    await audit(tx, inspectionId, userId, `Monitoring point: ${POINT_OUTCOME_LABEL[outcome]}`, "MoisturePoint", pointId, {
      outcome,
      visitNumber: visit.visitNumber,
    });
    const value = { pointId, outcome, status };
    await completeKeyed(tx, userId, args.idempotency, value, 200);
    return value;
  });
}

/**
 * "Dry, monitoring stopped" needs the point's newest valid reading to be at or
 * below its drying goal, judged exactly as certification judges it (the job's
 * reference readings and stored material targets).
 * A stopped point is not read again, so stopping it while wet would leave a
 * wet last reading that blocks the drying goal with no way to replace it.
 */
async function assertPointIsDry(
  tx: Prisma.TransactionClient,
  inspectionId: string,
  pointId: string,
  label: string,
): Promise<void> {
  const last = await newestValidReading(tx, inspectionId, pointId);
  if (!last) {
    throw new VisitRefusal(409, "CONFLICT", `${label} has no reading yet. Take a reading before marking it dry.`);
  }
  const gap = (await loadDryingJudge(tx, inspectionId))(pointId);
  if (gap && gap.target === null) {
    throw new VisitRefusal(409, "CONFLICT", `${label}: its last reading can't be compared with a goal. Take a reference reading of the same material in an unaffected area first.`);
  }
  if (gap) {
    throw new VisitRefusal(
      409,
      "CONFLICT",
      `${label} is still above its drying goal (last reading ${last.moistureLevel}, goal ≤${gap.target}). Take a dry reading before marking it dry.`,
    );
  }
}

/** Undo a reason recorded on this visit ("Undo removed"). */
export function clearPointOutcome(
  scope: Scope,
  args: { inspectionId: string; visitId: string; pointId: string; userId: string; now: Date; idempotency?: IdempotentRequest | null },
) {
  const { inspectionId, visitId, pointId, userId } = args;
  return underJobLock(scope, args.now, inspectionId, async (tx) => {
    const visit = await openVisitInTx(tx, inspectionId, visitId, SUBMITTED);
    // Not duePointInTx: an undo never reopens what an earlier visit stopped.
    const point = await tx.moisturePoint.findFirst({ where: { id: pointId, inspectionId }, select: POINT_SELECT });
    if (!point) throw new VisitRefusal(404, "NOT_FOUND", "Monitoring point not found");
    if (pointsDueOnVisit([point], visit.id).length === 0) {
      throw new VisitRefusal(409, "CONFLICT", `${pointLabel(point)} is no longer being measured.`);
    }
    // D-028: marked cleared, never deleted; the audit log keeps what it was.
    const removed = await tx.siteVisitPointOutcome.updateMany({
      where: { siteVisitId: visit.id, pointId, clearedAt: null },
      data: { clearedAt: args.now },
    });
    // Only a close made by this visit is undone; an earlier visit's stands.
    await tx.moisturePoint.updateMany({
      where: { id: pointId, inspectionId, closedInVisitId: visit.id },
      data: { status: "ACTIVE", closedInVisitId: null },
    });
    if (removed.count > 0) {
      await audit(tx, inspectionId, userId, "Monitoring point reason undone", "MoisturePoint", pointId, {
        visitNumber: visit.visitNumber,
      });
    }
    const value = { pointId, status: "ACTIVE" as const };
    await completeKeyed(tx, userId, args.idempotency, value, 200);
    return value;
  });
}

export interface RoundRow {
  id: string;
  room: string;
  position: string | null;
  material: string;
  status: "ACTIVE" | "REMOVED" | "STOPPED";
  last: { moistureLevel: number; recordedAt: Date; visitNumber: number | null } | null;
  today: { readingId: string; moistureLevel: number } | null;
  outcome: PointOutcome | null;
  /** Accounted for, by the same rule Submit visit applies. */
  done: boolean;
}

/**
 * The round for one visit: each point measured on it, with its last reading
 * from an earlier visit, today's reading or reason, and a count. Reads only.
 */
export async function loadVisitRound(inspectionId: string, visitId: string) {
  const visit = await prisma.siteVisit.findFirst({
    where: { id: visitId, inspectionId },
    select: { id: true, visitNumber: true, submittedAt: true },
  });
  if (!visit) return null;

  const [allPoints, visitReadings, outcomes] = await Promise.all([
    prisma.moisturePoint.findMany({
      where: { inspectionId },
      select: POINT_SELECT,
      orderBy: [{ room: "asc" }, { createdAt: "asc" }],
    }),
    // Invalidated ones too: the point was still measured on that visit.
    prisma.moistureReading.findMany({
      where: { inspectionId, siteVisitId: visit.id, pointId: { not: null } },
      select: { pointId: true },
    }),
    prisma.siteVisitPointOutcome.findMany({
      where: { siteVisitId: visit.id, clearedAt: null },
      select: { pointId: true, outcome: true },
    }),
  ]);
  const outcomeBy = new Map(outcomes.map((o) => [o.pointId, o.outcome as PointOutcome]));
  // An open visit's round is what the submit check asks for. A submitted
  // visit's round is what it recorded, so a point closed or reopened since
  // never changes it.
  const aboveGoal = visit.submittedAt
    ? new Set<string>()
    : await stoppedPointsAboveGoal(
        prisma,
        inspectionId,
        allPoints.filter((p) => p.status === "STOPPED").map((p) => p.id),
      );
  const points = visit.submittedAt
    ? roundOnSubmittedVisit(allPoints, new Set(visitReadings.map((r) => r.pointId as string)), outcomeBy)
    : pointsDueOnVisit(allPoints, visit.id, aboveGoal).map((p) => (p.status === "STOPPED" && p.closedInVisitId !== visit.id ? { ...p, status: "ACTIVE" as const } : p));
  const ids = points.map((p) => p.id);
  const readings = ids.length
    ? await prisma.moistureReading.findMany({
        where: { inspectionId, pointId: { in: ids }, invalidatedAt: null },
        select: {
          id: true,
          pointId: true,
          moistureLevel: true,
          recordedAt: true,
          siteVisitId: true,
          siteVisit: { select: { visitNumber: true } },
        },
        orderBy: [{ recordedAt: "desc" }, { id: "desc" }],
      })
    : [];

  const readToday = new Set(readings.filter((r) => r.siteVisitId === visit.id).map((r) => r.pointId as string));
  // Submit was refused until every point was done, so a submitted round is
  // complete even if a reading was invalidated later (its `today` is null).
  const missing = new Set(
    visit.submittedAt
      ? []
      : evaluateVisitRound(points, visit.id, readToday, new Set(outcomeBy.keys()), aboveGoal).map((m) => m.field),
  );
  const rows: RoundRow[] = points.map((p) => {
    const mine = readings.filter((r) => r.pointId === p.id);
    const today = mine.find((r) => r.siteVisitId === visit.id) ?? null;
    // The most recent reading from a strictly earlier visit.
    const last = mine.find((r) => r.siteVisit !== null && r.siteVisit.visitNumber < visit.visitNumber) ?? null;
    return {
      id: p.id,
      room: p.room,
      position: p.position,
      material: p.material,
      status: p.status,
      last: last
        ? { moistureLevel: last.moistureLevel, recordedAt: last.recordedAt, visitNumber: last.siteVisit?.visitNumber ?? null }
        : null,
      today: today ? { readingId: today.id, moistureLevel: today.moistureLevel } : null,
      outcome: outcomeBy.get(p.id) ?? null,
      done: !missing.has(`point:${p.id}`),
    };
  });
  const done = rows.filter((r) => r.done).length;
  return { visit, points: rows, done, total: rows.length };
}
