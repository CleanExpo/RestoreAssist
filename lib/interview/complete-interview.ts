import { Prisma, type PrismaClient } from "@prisma/client";
import { saveFirstEvent } from "@/lib/analytics/first-event";
import { mirrorToPostHog } from "@/lib/analytics/track";
import { ownRecords } from "@/lib/auth/own-records";
import {
  askedQuestions,
  currentAnswers,
  interviewProgress,
  madeOf,
  ownQuestionIds,
} from "@/lib/interview/saved-answers";
import type { Question } from "@/lib/interview/types";

/** The business's own questions an interview asks that are still in use, by id. */
export async function ownQuestionsOf(
  db: Pick<Prisma.TransactionClient, "interviewQuestion">,
  standardsReferences: string | null,
) {
  return questionsInUse(db, ownQuestionIds(standardsReferences));
}

/** Those of these questions of a business's own that are still in use, by id. */
export async function questionsInUse(
  db: Pick<Prisma.TransactionClient, "interviewQuestion">,
  ids: string[],
) {
  const own = ids.length
    ? await db.interviewQuestion.findMany({
        where: { id: { in: ids }, isActive: true },
        select: { id: true, text: true, type: true },
      })
    : [];
  return new Map(
    own.map(({ id, text, type }) => [
      id,
      { text, type: type.toLowerCase() as Question["type"] },
    ]),
  );
}

/**
 * Takes an interview for one change at a time and reads it as it then is. Two
 * changes read and written side by side would each drop the other. Null when it
 * is not there, or is not this person's once the wait for it is over.
 *
 * An interview started before its questions were saved with it has them worked
 * out and saved here, once, so that every later change goes by the same ones.
 */
export async function lockInterview(
  tx: Prisma.TransactionClient,
  id: string,
  userId: string,
) {
  await tx.$queryRaw(
    Prisma.sql`SELECT "id" FROM "InterviewSession" WHERE "id" = ${id} FOR UPDATE`,
  );
  const interview = await tx.interviewSession.findFirst({
    where: { AND: [{ id }, await ownRecords(userId, tx)] },
    include: { responses: true },
  });
  if (!interview) return null;
  const { standardsReferences } = interview;
  const ownQuestions = await ownQuestionsOf(tx, standardsReferences);
  if (askedQuestions(standardsReferences)) return { ...interview, ownQuestions };
  const { record } = madeOf(
    interview,
    currentAnswers(interview.answers, interview.responses),
  );
  await tx.interviewSession.update({ where: { id }, data: { standardsReferences: record } });
  return { ...interview, ownQuestions, standardsReferences: record };
}

/** What a page left open is told about an interview that was abandoned. */
export const ABANDONED_MESSAGE =
  "This interview was abandoned, so nothing was saved. Open it again to carry on.";

/** It cannot be finished: questions are waiting for an answer, or it was abandoned. */
export class InterviewUnfinishedError extends Error {
  constructor(open: number | "abandoned") {
    super(
      open === "abandoned"
        ? ABANDONED_MESSAGE
        : `${open === 1 ? "One question still needs" : `${open} questions still need`} an answer. Open the interview again to finish it.`,
    );
  }
}

/**
 * Runs a change that can finish an interview. A refusal undoes all of it, so an
 * older interview's questions, worked out on the way, are then saved by
 * themselves: the next try goes by the same ones.
 */
export async function finishing<T>(
  db: PrismaClient,
  id: string,
  owner: string,
  change: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  try {
    return await db.$transaction(change);
  } catch (error) {
    if (error instanceof InterviewUnfinishedError) {
      // It was refused either way, and that is what has to be said.
      await db.$transaction((tx) => lockInterview(tx, id, owner)).catch(() => null);
    }
    throw error;
  }
}

/**
 * Marks an interview finished: the one way every route does it. The first
 * finishing time is the one that counts, so finishing again, or twice at once,
 * never moves it. Its owner's first finished interview is recorded with it.
 *
 * Gives the finished interview and what to run once the transaction has been
 * saved, or null when there is no such interview.
 */
export async function completeInterview(
  tx: Prisma.TransactionClient,
  id: string,
  owner: string,
) {
  const interview = await lockInterview(tx, id, owner);
  if (!interview) return null;
  const progress = interviewProgress(
    interview,
    currentAnswers(interview.answers, interview.responses),
  );
  if (interview.status === "ABANDONED") throw new InterviewUnfinishedError("abandoned");
  if (progress.open.length > 0) throw new InterviewUnfinishedError(progress.open.length);

  const completedAt = interview.completedAt ?? new Date();
  // The figures the lists show are saved with it, however it was finished.
  await tx.interviewSession.update({
    where: { id },
    data: {
      completedAt,
      status: "COMPLETED",
      totalAnswersGiven: progress.answered,
      totalQuestionsAsked: progress.total,
    },
  });

  // RA-1246: first_interview_completed (first-time only)
  const { userId } = interview;
  const event = { sessionId: id };
  const first = await saveFirstEvent(tx, userId, "first_interview_completed", event);
  return {
    interview: { ...interview, completedAt, status: "COMPLETED" as const },
    progress,
    afterSave: () => {
      if (first) mirrorToPostHog(userId, "first_interview_completed", event);
    },
  };
}
