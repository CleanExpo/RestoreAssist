import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ownRecords } from "@/lib/auth/own-records";
import { apiError, fromException } from "@/lib/api-errors";
import {
  ABANDONED_MESSAGE,
  InterviewUnfinishedError,
  completeInterview,
  finishing,
  lockInterview,
  ownQuestionsOf,
} from "@/lib/interview/complete-interview";
import {
  currentAnswers,
  interviewForPage,
  interviewProgress,
  savedAnswers,
  type CurrentAnswer,
} from "@/lib/interview/saved-answers";

// GET - Get single interview session by ID
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    // Get user from database to get userId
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

    const { id } = await params;

    if (!id) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Interview ID is required",
        status: 400,
      });
    }

    // First check if session exists
    const interviewSession = await prisma.interviewSession.findFirst({
      where: {
        id,
        ...(await ownRecords(user.id)),
      },
      include: {
        formTemplate: {
          select: { id: true, name: true, formType: true, category: true },
        },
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
      },
    });

    if (!interviewSession) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Session not found",
        status: 404,
      });
    }

    // Counted now. One finished before every question was needed still says
    // that it was finished, and how many were never answered.
    const progress = interviewProgress(
      {
        ...interviewSession,
        ownQuestions: await ownQuestionsOf(prisma, interviewSession.standardsReferences),
      },
      currentAnswers(interviewSession.answers, interviewSession.responses),
    );
    return NextResponse.json({
      session: {
        ...interviewSession,
        ...interviewForPage(interviewSession),
        totalAnswersGiven: progress.answered,
        totalQuestionsAsked: progress.total,
        unanswered: progress.open.length,
      },
    });
  } catch (error) {
    // RA-786: do not leak error.message to clients (fromException emits a
    // generic message; detail goes to reportError only).
    return fromException(request, error, { stage: "get" });
  }
}

const STATUSES = ["IN_PROGRESS", "STARTED", "ABANDONED", "COMPLETED"] as const;
type Fields = Record<string, unknown>;

const isObject = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether this is a time that has been or will be: 30 February never is. */
function isRealTime(value: unknown): value is string {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) return false;
  const [, y, m, d] = (/^(\d{4})-(\d\d)-(\d\d)(?:T|$)/.exec(value) ?? []).map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDate() === d;
}

/** What a PATCH asks for, or what is wrong with it. */
function readChange(
  body: unknown,
):
  | { problem: string }
  | { fields?: Fields; status?: (typeof STATUSES)[number] } {
  if (!isObject(body)) return { problem: "The change must be a JSON object." };
  const { autoPopulatedFields, completedAt } = body;

  let fields: unknown = autoPopulatedFields ?? undefined;
  if (typeof fields === "string") {
    try {
      fields = JSON.parse(fields);
    } catch {
      return { problem: "autoPopulatedFields is not valid JSON." };
    }
  }
  if (fields !== undefined && !isObject(fields)) {
    return { problem: "autoPopulatedFields must be a set of fields." };
  }
  const copy = fields?.__autosave;
  if (copy !== undefined && !(isObject(copy) && isRealTime(copy.savedAt) && Array.isArray(copy.answers))) {
    return { problem: "__autosave must be the answers and when they were saved." };
  }
  if (completedAt != null && !isRealTime(completedAt)) {
    return { problem: "completedAt is not a date." };
  }
  // A finishing time on its own also says the interview is finished.
  const asked = body.status ?? (completedAt != null ? "COMPLETED" : undefined);
  const status = STATUSES.find((known) => known === asked);
  if (asked !== undefined && !status) return { problem: "Unknown status." };
  return { fields, status };
}

/**
 * The page's safety copy of the answers and the fields read from them share a
 * column. Saving one leaves the other alone, a few fields leave the rest, and a
 * late copy never replaces a newer one.
 *
 * Every answer is saved as it is given, so a page left open can only hold older
 * ones. The copy kept is of the answers as they are saved now.
 */
function mergeFields(kept: Fields, sent: Fields, answers: CurrentAnswer[]): Fields {
  const { __autosave: old, ...fields } = kept;
  const { __autosave: copy, ...sentFields } = sent;
  const savedAt = (value: unknown) =>
    isObject(value) && typeof value.savedAt === "string" ? Date.parse(value.savedAt) || 0 : 0;
  const newest =
    isObject(copy) && savedAt(copy) >= savedAt(old)
      ? {
          savedAt: copy.savedAt,
          answers: answers.map(({ questionId, questionText, answer }) => ({
            questionId,
            questionText,
            answer,
          })),
        }
      : old;
  return {
    ...fields,
    ...sentFields,
    ...(newest !== undefined ? { __autosave: newest } : {}),
  };
}

// PATCH - Update interview session (e.g. save autoPopulatedFields and mark COMPLETED)
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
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

    const { id } = await params;
    if (!id) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Interview ID is required",
        status: 400,
      });
    }

    const body: unknown = await request.json().catch(() => undefined);
    const change = readChange(body);
    if ("problem" in change) {
      return apiError(request, {
        code: "VALIDATION",
        message: change.problem,
        status: 400,
      });
    }

    const saved = await finishing(prisma, id, user.id, async (tx) => {
      const interview = await lockInterview(tx, id, user.id);
      if (!interview) return "missing" as const;
      // A page left open must not reopen a finished interview.
      const finished = interview.status === "COMPLETED" || interview.completedAt;
      if (change.status && change.status !== "COMPLETED" && finished) {
        return "finished" as const;
      }
      // Nor carry on with one that was abandoned: opening it again does that.
      if (interview.status === "ABANDONED" && change.status && change.status !== "ABANDONED") {
        return "abandoned" as const;
      }
      const fields =
        change.fields &&
        mergeFields(savedAnswers(interview.autoPopulatedFields), change.fields, [
          ...currentAnswers(interview.answers, interview.responses).values(),
        ]);
      const status = change.status === "COMPLETED" ? undefined : change.status;
      if (fields || status) {
        await tx.interviewSession.update({
          where: { id },
          data: {
            ...(fields ? { autoPopulatedFields: JSON.stringify(fields) } : {}),
            ...(status
              ? { status, abandonedAt: status === "ABANDONED" ? new Date() : null }
              : {}),
          },
        });
      }
      // The server's own time: a device's clock can say anything.
      return {
        done: change.status === "COMPLETED" ? await completeInterview(tx, id, user.id) : null,
      };
    });
    if (saved === "missing") {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Session not found",
        status: 404,
      });
    }
    if (saved === "abandoned") {
      return apiError(request, {
        code: "CONFLICT",
        message: ABANDONED_MESSAGE,
        status: 409,
      });
    }
    if (saved === "finished") {
      return apiError(request, {
        code: "CONFLICT",
        message:
          "This interview is already finished, so nothing was changed. Reload the page to see it.",
        status: 409,
      });
    }

    saved.done?.afterSave();

    return NextResponse.json({
      success: true,
      sessionId: id,
      // Finished, as it was saved: another page can have corrected an answer.
      ...(saved.done ? { session: interviewForPage(saved.done.interview) } : {}),
    });
  } catch (error) {
    if (error instanceof InterviewUnfinishedError) {
      return apiError(request, {
        code: "CONFLICT",
        message: error.message,
        status: 409,
      });
    }
    return fromException(request, error, { stage: "update" });
  }
}

// DELETE - Delete single interview session (user must own it)
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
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

    const { id } = await params;

    if (!id) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Interview ID is required",
        status: 400,
      });
    }

    const interviewSession = await prisma.interviewSession.findFirst({
      where: { id, ...(await ownRecords(user.id)) },
      select: { id: true },
    });

    if (!interviewSession) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Interview session not found",
        status: 404,
      });
    }

    await prisma.interviewSession.delete({
      where: { id, ...(await ownRecords(user.id)) },
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    return fromException(request, error, { stage: "delete" });
  }
}
