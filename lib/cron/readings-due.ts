import type { InspectionStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import type { CronJobResult } from "./runner";

/**
 * Drying readings due (gap 5, 17 Dec 2026).
 *
 * A drying job needs a set of moisture readings at least once a day; a day
 * with none is a day the insurer can refuse to pay. Nothing reminded anyone,
 * so jobs drifted. Once a day this finds open jobs whose latest valid reading
 * is more than READINGS_DUE_AFTER_HOURS old and tells:
 *   - the technician who owns the job,
 *   - whoever is assigned to its current or next visit, and
 *   - the owner of the business,
 * with an in-app notification that links to the job.
 *
 * Which jobs: the job has at least one valid (not invalidated) reading, so
 * monitoring has started, and its latest one is between
 * READINGS_DUE_AFTER_HOURS and READINGS_STALE_AFTER_DAYS old. Older than that,
 * the job is treated as finished or abandoned and is left alone, so a backlog
 * of old jobs is never nagged. Closed, billed, completed and rejected jobs are
 * skipped.
 *
 * Once a day per person per job: a notification already sent for the same job
 * since the start of this run's day is not sent again, so a retry or a
 * catch-up run never doubles it.
 *
 * Overlap: a general staff-tasks system is being built separately. This uses
 * the existing Notification model only (no new table), so it can be moved
 * onto staff tasks when they land without a data migration.
 */

export const READINGS_DUE_AFTER_HOURS = 24;
export const READINGS_STALE_AFTER_DAYS = 14;
/** Jobs handled per run; the rest are counted and picked up the next day. */
export const READINGS_DUE_MAX_JOBS = 500;

const CLOSED_STATUSES: InspectionStatus[] = ["CLOSED", "COMPLETED", "REJECTED", "IN_BILLING", "ARCHIVED", "DRAFT"];

export const READINGS_DUE_TITLE = "Drying readings due";

export interface ReadingsDueOptions {
  now?: Date;
  dryRun?: boolean;
}

export async function sendReadingsDueReminders(
  opts: ReadingsDueOptions = {},
): Promise<CronJobResult> {
  const now = opts.now ?? new Date();
  const dueBefore = new Date(now.getTime() - READINGS_DUE_AFTER_HOURS * 3_600_000);
  const staleBefore = new Date(now.getTime() - READINGS_STALE_AFTER_DAYS * 86_400_000);
  const dayStart = new Date(now.getTime() - 20 * 3_600_000);

  // Latest valid reading per job, only for jobs whose latest is in the window.
  const latest = await prisma.moistureReading.groupBy({
    by: ["inspectionId"],
    where: { invalidatedAt: null },
    _max: { recordedAt: true },
    having: { recordedAt: { _max: { lt: dueBefore, gte: staleBefore } } },
    orderBy: { inspectionId: "asc" },
    take: READINGS_DUE_MAX_JOBS + 1,
  });
  const truncated = latest.length > READINGS_DUE_MAX_JOBS;
  const window = latest.slice(0, READINGS_DUE_MAX_JOBS);
  if (window.length === 0) {
    return { itemsProcessed: 0, metadata: { jobsDue: 0, notified: 0 } };
  }
  const lastReadingAt = new Map(
    window.map((r) => [r.inspectionId, r._max.recordedAt as Date | null]),
  );

  const jobs = await prisma.inspection.findMany({
    where: {
      id: { in: window.map((r) => r.inspectionId) },
      status: { notIn: CLOSED_STATUSES },
    },
    select: {
      id: true,
      inspectionNumber: true,
      propertyAddress: true,
      userId: true,
      user: { select: { organization: { select: { ownerId: true } } } },
    },
    take: READINGS_DUE_MAX_JOBS,
  });
  if (jobs.length === 0) {
    return { itemsProcessed: 0, metadata: { jobsDue: 0, notified: 0, truncated } };
  }

  // Whoever is on the job's current or next visit.
  const visits = await prisma.jobAppointment.findMany({
    where: {
      inspectionId: { in: jobs.map((j) => j.id) },
      cancelledAt: null,
      assignedUserId: { not: null },
      endsAt: { gte: dayStart },
    },
    select: { inspectionId: true, assignedUserId: true },
    orderBy: { startsAt: "asc" },
    take: READINGS_DUE_MAX_JOBS * 4,
  });
  const assignees = new Map<string, Set<string>>();
  for (const v of visits) {
    if (!v.assignedUserId) continue;
    const set = assignees.get(v.inspectionId) ?? new Set<string>();
    set.add(v.assignedUserId);
    assignees.set(v.inspectionId, set);
  }

  let notified = 0;
  let alreadyToday = 0;
  for (const job of jobs) {
    // Recipients come only from this job's own rows: its owner, its visits'
    // assignees and its business owner. Nobody from another business.
    const recipients = new Set<string>([job.userId]);
    for (const a of assignees.get(job.id) ?? []) recipients.add(a);
    const owner = job.user?.organization?.ownerId;
    if (owner) recipients.add(owner);

    const link = `/dashboard/inspections/${job.id}`;
    const last = lastReadingAt.get(job.id);
    const hours = last ? Math.floor((now.getTime() - last.getTime()) / 3_600_000) : null;
    const message = `${job.inspectionNumber}${job.propertyAddress ? `, ${job.propertyAddress}` : ""}: no moisture readings for ${hours ?? READINGS_DUE_AFTER_HOURS} hours. Take today's readings so every drying day is supported.`;

    const sentToday = await prisma.notification.findMany({
      where: {
        userId: { in: [...recipients] },
        link,
        title: READINGS_DUE_TITLE,
        createdAt: { gte: dayStart },
      },
      select: { userId: true },
      take: recipients.size,
    });
    const skip = new Set(sentToday.map((n) => n.userId));
    alreadyToday += skip.size;
    const toSend = [...recipients].filter((u) => !skip.has(u));
    if (toSend.length === 0) continue;
    if (!opts.dryRun) {
      await prisma.notification.createMany({
        data: toSend.map((userId) => ({
          userId,
          type: "WARNING" as const,
          title: READINGS_DUE_TITLE,
          message,
          link,
        })),
      });
    }
    notified += toSend.length;
  }

  return {
    itemsProcessed: notified,
    metadata: {
      jobsDue: jobs.length,
      notified,
      alreadyToday,
      truncated,
      dryRun: Boolean(opts.dryRun),
    },
  };
}
