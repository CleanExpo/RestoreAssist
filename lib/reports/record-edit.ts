import { Prisma } from "@prisma/client";
import type { NextRequest } from "next/server";
import { calendarDay, dayKey, keptCompletion } from "@/lib/analytics/report-period";
import { apiError } from "@/lib/api-errors";
import { ownRecords } from "@/lib/auth/own-records";
import { DEFAULT_ORGANIZATION_TIMEZONE } from "@/lib/locale/organization-locale";
import { prisma } from "@/lib/prisma";

/** What a save by a person records of itself. */
type Edit = { lastEditedBy: string; lastEditedAt: Date };

/**
 * Saves a person's work on a report of theirs. `write` is given what the save
 * records of itself and the condition to write under, and does the one update.
 *
 * The report's finish is settled first, so that the edit neither moves it nor
 * makes one of the day the work was due. All of it is one transaction: a save
 * that is refused leaves nothing behind. Whose report it is is read again here,
 * with their account held, so that a save which began before they left their
 * business can't finish after it.
 */
export function saveEdit<T>(
  userId: string,
  reportId: string,
  write: (
    edit: Edit,
    own: { id: string } & Awaited<ReturnType<typeof ownRecords>>,
    tx: Prisma.TransactionClient,
  ) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR SHARE`);
      await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Report" WHERE "id" = ${reportId} FOR UPDATE`);
      const own = { id: reportId, ...(await ownRecords(userId, tx)) };
      const report = await tx.report.findUnique({
        where: own,
        select: { status: true, completionDate: true, lastEditedAt: true, createdAt: true },
      });
      const kept = report && keptCompletion(report);
      if (report && kept?.getTime() !== report.completionDate?.getTime()) {
        await tx.report.update({ where: own, data: { completionDate: kept } });
      }
      return write({ lastEditedBy: userId, lastEditedAt: new Date() }, own, tx);
    },
    { maxWait: 10_000, timeout: 15_000 },
  );
}

/** Refused, and not put right: another date would be a finish nobody gave. */
export const finishStillToCome = (request: NextRequest) =>
  apiError(request, {
    code: "VALIDATION",
    message: "A finished report can't have a completion date still to come. Choose today or an earlier day",
    status: 400,
    fields: { completionDate: "still to come" },
  });

/**
 * The finish to save for a day somebody gives, or null for one still to come:
 * nothing was finished on it. Today, before its first moment in UTC, is now. It
 * is today where the business is, which is ahead of the server most mornings.
 */
export async function finishedOn(userId: string, given: Date): Promise<Date | null> {
  const now = new Date();
  if (given <= now) return given;
  if (given.getTime() % 86_400_000 !== 0) return null;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { organization: { select: { timezone: true } } },
  });
  const today = dayKey(calendarDay(user?.organization?.timezone || DEFAULT_ORGANIZATION_TIMEZONE.AU)(now));
  return given.toISOString().startsWith(today) ? now : null;
}
