import type { Prisma } from "@prisma/client";
import { keptCompletion } from "@/lib/analytics/report-period";
import { prisma } from "@/lib/prisma";

/**
 * What a save by a person records of itself: give it to the update that saves
 * their work. The report's finish is settled first, so that the edit neither
 * moves it nor makes one of the day the work was due. A date saved since the
 * report was read stands.
 */
export async function recordEdit(
  userId: string,
  report: { id: string } & Parameters<typeof keptCompletion>[0],
  db: Pick<Prisma.TransactionClient, "report"> = prisma,
): Promise<{ lastEditedBy: string; lastEditedAt: Date }> {
  const kept = keptCompletion(report);
  if (kept?.getTime() !== report.completionDate?.getTime()) {
    await db.report.updateMany({
      where: { id: report.id, completionDate: report.completionDate },
      data: { completionDate: kept },
    });
  }
  return { lastEditedBy: userId, lastEditedAt: new Date() };
}
