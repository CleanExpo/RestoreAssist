import { NextRequest, NextResponse } from "next/server";
import { InterviewStatus } from "@prisma/client";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ownRecords } from "@/lib/auth/own-records";
import { apiError, fromException } from "@/lib/api-errors";
import { questionsInUse } from "@/lib/interview/complete-interview";
import {
  currentAnswers,
  estimatedMinutes,
  interviewProgress,
  ownQuestionIds,
} from "@/lib/interview/saved-answers";

/** Further than any list goes, and no further than the database can count. */
const LAST_PAGE = 1_000_000;

// GET - List interview sessions for current user
export async function GET(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    const user = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: { id: true },
    });
    if (!user) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "User not found",
        status: 404,
      });
    }

    const { searchParams } = request.nextUrl;
    const status = searchParams.get("status");
    if (status && !Object.hasOwn(InterviewStatus, status)) {
      return apiError(request, {
        code: "VALIDATION",
        message: "status must be STARTED, IN_PROGRESS, COMPLETED or ABANDONED.",
        status: 400,
      });
    }
    // Bound pagination so ?page=-1 or ?limit=1e9 can't force negative skip
    // (Prisma throws) or unbounded/NaN result sets (OOM + runtime-error risk).
    const page = Math.min(
      LAST_PAGE,
      Math.max(1, parseInt(searchParams.get("page") || "1", 10) || 1),
    );
    const limit = Math.min(
      100,
      Math.max(1, parseInt(searchParams.get("limit") || "20", 10) || 20),
    );
    const skip = (page - 1) * limit;

    const where: any = { ...(await ownRecords(user.id)) };
    if (status) {
      where.status = status;
    }

    // Explicit select (CLAUDE.md rule 4) — leaves out the heavy JSON columns the
    // list has no use for. The answers and questions are only read to count
    // them, and are not sent.
    const [sessions, total] = await Promise.all([
      prisma.interviewSession.findMany({
        where,
        select: {
          id: true,
          status: true,
          startedAt: true,
          completedAt: true,
          abandonedAt: true,
          totalQuestionsAsked: true,
          standardsReferences: true,
          answers: true,
          responses: {
            select: {
              id: true,
              questionId: true,
              questionText: true,
              answerValue: true,
              answerType: true,
              answeredAt: true,
            },
          },
          estimatedTimeMinutes: true,
          actualTimeMinutes: true,
          userTierLevel: true,
          technicianExperience: true,
          reportId: true,
          createdAt: true,
          updatedAt: true,
          formTemplate: {
            select: { id: true, name: true, formType: true, category: true },
          },
        },
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
      }),
      prisma.interviewSession.count({ where }),
    ]);

    // Counted now, as the interview itself counts them: a question can have been
    // withdrawn since the last answer was saved.
    const ownQuestions = await questionsInUse(prisma, [
      ...new Set(sessions.flatMap((s) => ownQuestionIds(s.standardsReferences))),
    ]);
    const counted = sessions.map(
      ({ answers, responses, standardsReferences, ...shown }) => {
        const interview = { ...shown, standardsReferences, ownQuestions };
        const given = currentAnswers(answers, responses);
        const progress = interviewProgress(interview, given);
        return {
          ...shown,
          totalQuestionsAsked: progress.total,
          totalAnswersGiven: progress.answered,
          estimatedTimeMinutes: estimatedMinutes(interview, given),
        };
      },
    );

    return NextResponse.json({
      sessions: counted,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  } catch (error) {
    return fromException(request, error, { stage: "list" });
  }
}
