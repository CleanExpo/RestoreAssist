import type { Prisma } from "@prisma/client";

/**
 * Marks an interview finished: the one way every route does it. The first
 * finishing time is the one that counts, so finishing again, or twice at once,
 * never moves it. Answers that time, or null when there is no such interview.
 */
export async function completeInterview(
  db: Pick<Prisma.TransactionClient, "interviewSession">,
  id: string,
  at: Date = new Date(),
): Promise<Date | null> {
  const { count } = await db.interviewSession.updateMany({
    where: { id, completedAt: null },
    data: { completedAt: at, status: "COMPLETED" },
  });
  if (count === 0) {
    await db.interviewSession.updateMany({
      where: { id, status: { not: "COMPLETED" } },
      data: { status: "COMPLETED" },
    });
  }
  const finished = await db.interviewSession.findUnique({
    where: { id },
    select: { completedAt: true },
  });
  return finished?.completedAt ?? null;
}
