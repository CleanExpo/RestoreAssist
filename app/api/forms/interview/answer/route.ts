/**
 * Answer Submission Endpoint
 * POST /api/forms/interview/answer
 *
 * Submits an answer to the current interview question
 * Returns the next question or completion status
 */

import { NextRequest, NextResponse } from "next/server";
import { Prisma, QuestionType } from "@prisma/client";
import { getServerSession } from "next-auth/next";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";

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
      const { sessionId, answer } = body;
      const questionId: unknown = body.questionId;

      if (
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
      const interviewSession = await prisma.interviewSession.findUnique({
        where: { id: sessionId },
        select: { userId: true, totalQuestionsAsked: true },
      });

      if (!interviewSession) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Interview session not found",
          status: 404,
        });
      }

      // Verify session belongs to user
      if (interviewSession.userId !== user.id) {
        return apiError(request, {
          code: "FORBIDDEN",
          message: "Unauthorized: session does not belong to user",
          status: 403,
        });
      }

      const question = await prisma.interviewQuestion.findFirst({
        where: { id: questionId, isActive: true },
        select: { text: true, type: true },
      });
      const totalQuestions = interviewSession.totalQuestionsAsked;

      const saved = await prisma.$transaction(async (tx) => {
        // One answer at a time per interview. Two answers read and written
        // side by side would each drop the other.
        const [locked] = await tx.$queryRaw<Array<{ answers: string | null }>>(
          Prisma.sql`SELECT "answers" FROM "InterviewSession" WHERE "id" = ${sessionId} FOR UPDATE`,
        );
        if (!locked) return null;
        const answers: Record<string, unknown> = locked.answers
          ? JSON.parse(locked.answers)
          : {};
        answers[questionId] = answer;
        const totalAnswered = Object.keys(answers).length;
        const status =
          totalAnswered === totalQuestions
            ? ("COMPLETED" as const)
            : ("IN_PROGRESS" as const);

        await tx.interviewSession.update({
          where: { id: sessionId },
          data: {
            answers: JSON.stringify(answers),
            totalAnswersGiven: totalAnswered,
            status,
          },
        });

        // A changed or repeated answer replaces the earlier one.
        if (question) {
          await tx.interviewResponse.deleteMany({
            where: { interviewSessionId: sessionId, questionId },
          });
          await tx.interviewResponse.create({
            data: {
              interviewSessionId: sessionId,
              questionId,
              questionText: question.text,
              answerValue:
                typeof answer === "string" ? answer : JSON.stringify(answer),
              answerType: question.type as unknown as QuestionType,
              answeredAt: new Date(),
            },
          });
        }
        return { totalAnswered, status };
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
        progressPercentage:
          totalQuestions > 0
            ? Math.min(
                100,
                Math.round((saved.totalAnswered / totalQuestions) * 100),
              )
            : 0,
        sessionStatus: saved.status,
        message: "Answer recorded successfully",
      });
    } catch (error) {
      // RA-786: do not leak error.message to clients
      return fromException(request, error, { stage: "answer" });
    }
  });
}
