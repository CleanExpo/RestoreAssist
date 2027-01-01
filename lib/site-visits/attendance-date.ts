/**
 * RA-9304: the attendance date of a job whose inspection date nobody typed.
 *
 * A job logged through office intake starts with no inspection date, and only
 * the New Inspection form has a box for one, so its submit was always refused.
 * The arrival a technician recorded on a site visit is the attendance itself,
 * so its calendar date is used. This is the only stand-in allowed (RA-7861):
 * never the current time, the booking, or when the job was created.
 *
 * The day is read in the timezone of the business that owns the job, and
 * returned as the form stores a typed date: that day at UTC midnight.
 */
import { prisma } from "@/lib/prisma";
import { resolveTimeZone, wallClockAt } from "@/lib/calendar/zoned-time";

/** Null when no visit on the job has a recorded arrival. */
export async function attendanceDateFromVisits(
  inspectionId: string,
  jobOwnerId: string,
): Promise<Date | null> {
  const visit = await prisma.siteVisit.findFirst({
    where: { inspectionId, arrivedAt: { not: null } },
    orderBy: { arrivedAt: "asc" },
    select: { arrivedAt: true },
  });
  if (!visit?.arrivedAt) return null;

  const owner = await prisma.user.findUnique({
    where: { id: jobOwnerId },
    select: { organization: { select: { timezone: true } } },
  });
  const { year, month, day } = wallClockAt(
    visit.arrivedAt,
    resolveTimeZone(owner?.organization?.timezone),
  );
  return new Date(Date.UTC(year, month - 1, day));
}
