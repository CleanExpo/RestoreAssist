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
  FOLLOW_UP_ID,
  askedQuestions,
  interviewProgress,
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

/** An AI follow-up somebody accepted. It brings its own question with it. */
function followUp(id: string, text: unknown) {
  return FOLLOW_UP_ID.test(id) &&
    typeof text === "string" &&
    text.trim() !== "" &&
    text.length <= 2_000
    ? { text: `AI follow-up: ${text.trim()}`, type: "TEXT" as const }
    : null;
}

/** When the answer was given, by the page's own count. Never in the future. */
function givenAt(value: unknown): Date {
  const now = Date.now();
  const at = typeof value === "string" ? Date.parse(value) : NaN;
  return new Date(Number.isNaN(at) ? now : Math.min(at, now));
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
      const answeredAt = givenAt(body?.answeredAt);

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

      const extra = followUp(questionId, body?.followUpQuestion);
      const question = extra ?? (await findQuestion(questionId));
      const asked = askedQuestions(interviewSession.standardsReferences);
      if (!question || (!extra && asked && !asked.has(questionId))) {
        return apiError(request, {
          code: "VALIDATION",
          message:
            "That question is no longer part of the interview. Nothing was saved.",
          status: 422,
        });
      }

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
        const responses = await tx.interviewResponse.findMany({
          where: { interviewSessionId: sessionId },
          select: { questionId: true, answerValue: true, answeredAt: true },
        });
        // A slow request must not undo a correction made after it was sent.
        const newer = responses.some(
          (saved) => saved.questionId === questionId && saved.answeredAt > answeredAt,
        );
        if (newer) return "newer" as const;
        if (!extra) answers[questionId] = answer;
        const progress = interviewProgress({
          ...interviewSession,
          answers,
          responses: responses.filter((saved) => saved.questionId !== questionId),
        });
        // A finished interview stays finished when an answer is corrected.
        const wasFinished = locked.status === "COMPLETED";
        const finished = wasFinished || progress.finished;

        await tx.interviewSession.update({
          where: { id: sessionId, ...mine },
          data: {
            answers: JSON.stringify(answers),
            totalAnswersGiven: progress.answered,
            ...(finished ? {} : { status: "IN_PROGRESS" as const }),
          },
        });
        const done =
          finished && !wasFinished ? await completeInterview(tx, sessionId) : null;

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
            answeredAt,
          },
        });
        return {
          done,
          progress,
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

      if (saved === "newer") {
        return apiError(request, {
          code: "CONFLICT",
          message:
            "A newer answer to this question is already saved, so this one was not. Reload the page to see it.",
          status: 409,
        });
      }
      saved.done?.afterSave();

      return NextResponse.json({
        success: true,
        sessionId,
        totalAnswered: saved.progress.answered,
        totalQuestions: saved.progress.total,
        progressPercentage: saved.progress.percentage,
        sessionStatus: saved.status,
        message: "Answer recorded successfully",
      });
    } catch (error) {
      // RA-786: do not leak error.message to clients
      return fromException(request, error, { stage: "answer" });
    }
  });
}
