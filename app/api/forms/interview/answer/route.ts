/**
 * Answer Submission Endpoint
 * POST /api/forms/interview/answer
 *
 * Submits an answer to the current interview question
 * Returns the next question or completion status
 */

import { NextRequest, NextResponse } from "next/server";
import { InterviewStatus, Prisma, QuestionType } from "@prisma/client";
import { getServerSession } from "next-auth/next";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import { INTERVIEW_QUESTION_LIBRARY } from "@/lib/interview/question-templates";
import { completeInterview } from "@/lib/interview/complete-interview";
import {
  answeredCount,
  interviewProgress,
  questionTotal,
  savedAnswers,
} from "@/lib/interview/saved-answers";
import { ownRecords } from "@/lib/auth/own-records";

/** The question being answered, or null when there is no such question. */
async function findQuestion(
  id: string,
): Promise<{ text: string; type: QuestionType } | null> {
  const standard = INTERVIEW_QUESTION_LIBRARY.find((q) => q.id === id);
  if (standard) {
    return {
      text: standard.text,
      type: standard.type.toUpperCase() as QuestionType,
    };
  }
  return prisma.interviewQuestion.findFirst({
    where: { id, isActive: true },
    select: { text: true, type: true },
  });
}

/**
 * The questions this interview was made of, from the question to standards list
 * saved when it started. Null for an interview started before that was saved.
 */
function askedQuestions(stored: string | null): Set<string> | null {
  const ids = Object.keys(savedAnswers(stored));
  return ids.length > 0 ? new Set(ids) : null;
}

export async function POST(request: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  }
  const userId = session.user.id;

  // RA-1266: answer submission writes InterviewResponse rows — retry
  // without idempotency double-inserts the answer.
  return withIdempotency(request, userId, async (rawBody) => {
    try {
      const user = await prisma.user.findUnique({
        where: { id: userId },
      });

      if (!user) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "User not found",
          status: 404,
        });
      }

      let body: any;
      try {
        body = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid JSON body",
          status: 400,
        });
      }
      const answer: unknown = body?.answer;
      const sessionId: unknown = body?.sessionId;
      const questionId: unknown = body?.questionId;

      if (
        typeof sessionId !== "string" ||
        !sessionId ||
        typeof questionId !== "string" ||
        !questionId ||
        answer === undefined
      ) {
        return apiError(request, {
          code: "VALIDATION",
          message: "sessionId, questionId and answer are required",
          status: 400,
        });
      }

      // Get interview session from database
      const mine = await ownRecords(user.id);
      const interviewSession = await prisma.interviewSession.findUnique({
        where: { id: sessionId, ...mine },
        select: { totalQuestionsAsked: true, standardsReferences: true },
      });

      if (!interviewSession) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Interview session not found",
          status: 404,
        });
      }

      const question = await findQuestion(questionId);
      const asked = askedQuestions(interviewSession.standardsReferences);
      if (!question || (asked && !asked.has(questionId))) {
        return apiError(request, {
          code: "VALIDATION",
          message:
            "That question is no longer part of the interview. Nothing was saved.",
          status: 422,
        });
      }
      const totalQuestions = questionTotal(interviewSession.totalQuestionsAsked);

      const saved = await prisma.$transaction(async (tx) => {
        // One answer at a time per interview. Two answers read and written
        // side by side would each drop the other.
        const [locked] = await tx.$queryRaw<
          Array<{ answers: string | null; status: InterviewStatus }>
        >(
          Prisma.sql`SELECT "answers", "status" FROM "InterviewSession" WHERE "id" = ${sessionId} FOR UPDATE`,
        );
        if (!locked) return null;
        const answers = savedAnswers(locked.answers);
        answers[questionId] = answer;
        const responses = await tx.interviewResponse.findMany({
          where: { interviewSessionId: sessionId },
          select: { questionId: true },
        });
        const totalAnswered = answeredCount(answers, responses);
        // A finished interview stays finished when an answer is corrected.
        const wasFinished = locked.status === "COMPLETED";
        const finished = wasFinished || totalAnswered >= totalQuestions;

        await tx.interviewSession.update({
          where: { id: sessionId, ...mine },
          data: {
            answers: JSON.stringify(answers),
            totalAnswersGiven: totalAnswered,
            ...(finished ? {} : { status: "IN_PROGRESS" as const }),
          },
        });
        if (finished && !wasFinished) await completeInterview(tx, sessionId);

        // A changed or repeated answer replaces the earlier one.
        await tx.interviewResponse.deleteMany({
          where: { interviewSessionId: sessionId, questionId },
        });
        await tx.interviewResponse.create({
          data: {
            interviewSessionId: sessionId,
            questionId,
            questionText: question.text,
            answerValue:
              answer === null || typeof answer === "string"
                ? answer
                : JSON.stringify(answer),
            answerType: question.type,
            answeredAt: new Date(),
          },
        });
        return {
          totalAnswered,
          status: finished ? ("COMPLETED" as const) : ("IN_PROGRESS" as const),
        };
      });
      if (!saved) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Interview session not found",
          status: 404,
        });
      }

      return NextResponse.json({
        success: true,
        sessionId,
        totalAnswered: saved.totalAnswered,
        totalQuestions,
        progressPercentage: interviewProgress(
          saved.totalAnswered,
          totalQuestions,
        ),
        sessionStatus: saved.status,
        message: "Answer recorded successfully",
      });
    } catch (error) {
      // RA-786: do not leak error.message to clients
      return fromException(request, error, { stage: "answer" });
    }
  });
}
