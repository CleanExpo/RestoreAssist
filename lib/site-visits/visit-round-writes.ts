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
import { CURRENT_DRYING_READING_SELECT } from "@/lib/moisture/current-drying";
import { evaluateDryingGoal, pickReferenceReadings, type MonitoredReading } from "@/lib/iicrc-dry-standards";
import { underJobLock, openVisitInTx, VisitRefusal } from "./visit-writes";
import {
  POINT_OUTCOME_LABEL,
  STATUS_AFTER_OUTCOME,
  pointLabel,
  pointsDueOnVisit,
  pointsOnVisitNumber,
  statusOnVisitNumber,
  type NewPoint,
  type PointOutcome,
} from "./visit-round";

const SUBMITTED = "This visit has been submitted and can no longer be changed.";
const POINT_SELECT = {
  id: true,
  room: true,
  position: true,
  material: true,
  dryTarget: true,
  status: true,
  closedInVisitId: true,
  sketchRoomId: true,
} as const;

type Scope = Prisma.InspectionWhereInput;

/** The point, if it belongs to this job and is measured on this visit. */
async function duePointInTx(tx: Prisma.TransactionClient, inspectionId: string, visitId: string, pointId: string) {
  const point = await tx.moisturePoint.findFirst({ where: { id: pointId, inspectionId }, select: POINT_SELECT });
  if (!point) throw new VisitRefusal(404, "NOT_FOUND", "Monitoring point not found");
  if (pointsDueOnVisit([point], visitId).length === 0) {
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
        select: { id: true },
      });
      if (!room) throw new VisitRefusal(422, "VALIDATION", "The selected room does not belong to this job.");
    }
    const point = await tx.moisturePoint.create({
      data: {
        inspectionId,
        room: data.room,
        position: data.position,
        material: data.material,
        dryTarget: data.dryTarget,
        sketchRoomId: data.sketchRoomId,
        createdInVisitId: visit.id,
        createdById: userId,
      },
      select: { id: true, room: true, position: true, material: true, dryTarget: true, status: true, sketchRoomId: true },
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
    if (args.idempotency) {
      const completed = await completeIdempotentSuccessInTransaction({
        tx,
        scope: userId,
        key: args.idempotency.key,
        method: args.idempotency.method,
        path: args.idempotency.path,
        rawBody: args.idempotency.rawBody,
        responseBody: JSON.stringify({ data: value }),
        responseStatus: 201,
      });
      // The key was taken over or expired: undo the point rather than risk two.
      if (!completed) {
        throw new VisitRefusal(409, "CONFLICT", "This request was already handled. Reload the round.");
      }
    }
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
  args: { inspectionId: string; visitId: string; pointId: string; userId: string; moistureLevel: number; now: Date },
) {
  const { inspectionId, visitId, pointId, userId, moistureLevel } = args;
  return underJobLock(scope, args.now, inspectionId, async (tx) => {
    const visit = await openVisitInTx(tx, inspectionId, visitId, SUBMITTED);
    const point = await duePointInTx(tx, inspectionId, visit.id, pointId);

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
      const gap = await pointDryingGap(tx, inspectionId, {
        location: reading.location,
        surfaceType: reading.surfaceType,
        unit: reading.unit,
        moistureLevel,
        pointTarget: point.dryTarget,
      });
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
    return { readingId: reading.id as string, moistureLevel, changed };
  });
}

/** Record why a point has no reading today. Material removed and dry close it. */
export function setPointOutcome(
  scope: Scope,
  args: { inspectionId: string; visitId: string; pointId: string; userId: string; outcome: PointOutcome; now: Date },
) {
  const { inspectionId, visitId, pointId, userId, outcome } = args;
  return underJobLock(scope, args.now, inspectionId, async (tx) => {
    const visit = await openVisitInTx(tx, inspectionId, visitId, SUBMITTED);
    const point = await duePointInTx(tx, inspectionId, visit.id, pointId);
    if (outcome === "NO_ACCESS") {
      const read = await tx.moistureReading.count({
        where: { inspectionId, pointId, siteVisitId: visit.id, invalidatedAt: null },
      });
      if (read > 0) {
        throw new VisitRefusal(409, "CONFLICT", `${pointLabel(point)} already has a reading today.`);
      }
    }
    if (outcome === "DRY_STOPPED") await assertPointIsDry(tx, inspectionId, pointId, pointLabel(point), point.dryTarget);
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
    return { pointId, outcome, status };
  });
}

/**
 * "Dry, monitoring stopped" needs the point's newest valid reading to be at or
 * below its drying goal, judged exactly as certification judges it (the job's
 * reference readings, the stored targets, the point's own stricter target).
 * A stopped point is not read again, so stopping it while wet would leave a
 * wet last reading that blocks the drying goal with no way to replace it.
 */
async function assertPointIsDry(
  tx: Prisma.TransactionClient,
  inspectionId: string,
  pointId: string,
  label: string,
  pointTarget: number | null,
): Promise<void> {
  const last = await tx.moistureReading.findFirst({
    where: { inspectionId, pointId, invalidatedAt: null },
    orderBy: [{ recordedAt: "desc" }, { id: "desc" }],
    select: { location: true, surfaceType: true, moistureLevel: true, unit: true },
  });
  if (!last) {
    throw new VisitRefusal(409, "CONFLICT", `${label} has no reading yet. Take a reading before marking it dry.`);
  }
  const gap = await pointDryingGap(tx, inspectionId, { ...last, pointTarget });
  if (gap) {
    throw new VisitRefusal(
      409,
      "CONFLICT",
      `${label} is still above its drying goal (last reading ${last.moistureLevel}, goal ≤${gap.target}). Take a dry reading before marking it dry.`,
    );
  }
}

async function pointDryingGap(
  tx: Prisma.TransactionClient,
  inspectionId: string,
  reading: MonitoredReading,
) {
  const [baselines, record] = await Promise.all([
    tx.moistureReading.findMany({
      where: { inspectionId, isBaseline: true, invalidatedAt: null },
      select: CURRENT_DRYING_READING_SELECT,
    }),
    tx.dryingGoalRecord.findUnique({ where: { inspectionId }, select: { materialTargets: true } }),
  ]);
  const { failing } = evaluateDryingGoal(
    [reading],
    (record?.materialTargets as Record<string, number> | null) ?? {},
    pickReferenceReadings(baselines),
  );
  return failing[0];
}

/** Undo a reason recorded on this visit ("Undo removed"). */
export function clearPointOutcome(
  scope: Scope,
  args: { inspectionId: string; visitId: string; pointId: string; userId: string; now: Date },
) {
  const { inspectionId, visitId, pointId, userId } = args;
  return underJobLock(scope, args.now, inspectionId, async (tx) => {
    const visit = await openVisitInTx(tx, inspectionId, visitId, SUBMITTED);
    await duePointInTx(tx, inspectionId, visit.id, pointId);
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
    return { pointId, status: "ACTIVE" as const };
  });
}

export interface RoundRow {
  id: string;
  room: string;
  position: string | null;
  material: string;
  dryTarget: number | null;
  status: "ACTIVE" | "REMOVED" | "STOPPED";
  last: { moistureLevel: number; recordedAt: Date; visitNumber: number | null } | null;
  today: { readingId: string; moistureLevel: number } | null;
  outcome: PointOutcome | null;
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

  // By visit number, so an earlier visit's round shows the points as they
  // stood then: not ones added later, and still the ones closed since.
  const points = pointsOnVisitNumber(
    await prisma.moisturePoint.findMany({
      where: { inspectionId },
      select: {
        ...POINT_SELECT,
        createdAt: true,
        createdInVisit: { select: { visitNumber: true } },
        closedInVisit: { select: { visitNumber: true } },
      },
      orderBy: [{ room: "asc" }, { createdAt: "asc" }],
    }),
    visit.visitNumber,
  );
  const ids = points.map((p) => p.id);
  const [readings, outcomes] = ids.length
    ? await Promise.all([
        prisma.moistureReading.findMany({
          where: { inspectionId, pointId: { in: ids }, invalidatedAt: null },
          select: {
            id: true,
            pointId: true,
            moistureLevel: true,
            recordedAt: true,
            siteVisitId: true,
            siteVisit: { select: { visitNumber: true } },
          },
          orderBy: { recordedAt: "desc" },
        }),
        prisma.siteVisitPointOutcome.findMany({
          where: { siteVisitId: visit.id, pointId: { in: ids }, clearedAt: null },
          select: { pointId: true, outcome: true },
        }),
      ])
    : [[], []];

  const outcomeBy = new Map(outcomes.map((o) => [o.pointId, o.outcome as PointOutcome]));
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
      dryTarget: p.dryTarget,
      // As it stood on this visit, not as it stands today.
      status: statusOnVisitNumber(p, visit.visitNumber) as typeof p.status,
      last: last
        ? { moistureLevel: last.moistureLevel, recordedAt: last.recordedAt, visitNumber: last.siteVisit?.visitNumber ?? null }
        : null,
      today: today ? { readingId: today.id, moistureLevel: today.moistureLevel } : null,
      outcome: outcomeBy.get(p.id) ?? null,
    };
  });
  const done = rows.filter((r) => r.today || r.outcome).length;
  return { visit, points: rows, done, total: rows.length };
}
