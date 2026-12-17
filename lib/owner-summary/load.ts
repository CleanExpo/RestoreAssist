import { prisma } from "@/lib/prisma";
import { resolveInspectionReach, type SessionLike } from "@/lib/auth/assert-tenancy";
import { ACTIVE_INSPECTION_STATUSES } from "@/lib/inspections/active-status";
import type { SummaryJobInput } from "./build";

/** Bounded read: a summary names at most a handful of jobs and counts the rest. */
export const MAX_SUMMARY_JOBS = 50;

/**
 * Open jobs within the caller's read reach (the same tenancy owner every
 * inspection list uses), with the counts the summary needs. Merged with AND,
 * never by assigning OR, per resolveInspectionReach's contract.
 */
export async function loadOwnerSummaryJobs(
  session: SessionLike,
): Promise<SummaryJobInput[] | null> {
  const reach = await resolveInspectionReach(session);
  if (!reach.ok) return null;

  const rows = await prisma.inspection.findMany({
    where: {
      AND: [reach.data, { status: { in: [...ACTIVE_INSPECTION_STATUSES] } }],
    },
    orderBy: { updatedAt: "asc" },
    take: MAX_SUMMARY_JOBS,
    select: {
      inspectionNumber: true,
      status: true,
      updatedAt: true,
      _count: {
        select: {
          moistureReadings: { where: { invalidatedAt: null } },
          photos: true,
          classifications: true,
        },
      },
    },
  });

  return rows.map((r) => ({
    jobNumber: r.inspectionNumber,
    status: r.status,
    updatedAt: r.updatedAt,
    moistureReadingCount: r._count.moistureReadings,
    photoCount: r._count.photos,
    classificationCount: r._count.classifications,
  }));
}
