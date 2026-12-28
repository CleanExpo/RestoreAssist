import type { Prisma } from "@prisma/client";
import { saveFirstEvent } from "@/lib/analytics/first-event";
import { mirrorToPostHog } from "@/lib/analytics/track";

/**
 * Marks an interview finished: the one way every route does it. The first
 * finishing time is the one that counts, so finishing again, or twice at once,
 * never moves it. Its owner's first finished interview is recorded with it.
 *
 * Gives that time and what to run once the transaction has been saved, or null
 * when there is no such interview.
 */
export async function completeInterview(
  tx: Prisma.TransactionClient,
  id: string,
  at: Date = new Date(),
): Promise<{ completedAt: Date; afterSave: () => void } | null> {
  const { count } = await tx.interviewSession.updateMany({
    where: { id, completedAt: null },
    data: { completedAt: at, status: "COMPLETED" },
  });
  if (count === 0) {
    await tx.interviewSession.updateMany({
      where: { id, status: { not: "COMPLETED" } },
      data: { status: "COMPLETED" },
    });
  }
  const finished = await tx.interviewSession.findUnique({
    where: { id },
    select: { completedAt: true, userId: true },
  });
  if (!finished?.completedAt) return null;

  // RA-1246: first_interview_completed (first-time only)
  const { userId, completedAt } = finished;
  const event = { sessionId: id };
  const first = await saveFirstEvent(tx, userId, "first_interview_completed", event);
  return {
    completedAt,
    afterSave: () => {
      if (first) mirrorToPostHog(userId, "first_interview_completed", event);
    },
  };
}
