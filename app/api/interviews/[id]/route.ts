import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ownRecords } from "@/lib/auth/own-records";
import { track, isFirstTime } from "@/lib/analytics/track";
import { apiError, fromException } from "@/lib/api-errors";
import { completeInterview } from "@/lib/interview/complete-interview";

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
          orderBy: { createdAt: "asc" },
          select: {
            id: true,
            questionId: true,
            questionText: true,
            answerValue: true,
            answerType: true,
            answeredAt: true,
            createdAt: true,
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

    return NextResponse.json({ session: interviewSession });
  } catch (error) {
    // RA-786: do not leak error.message to clients (fromException emits a
    // generic message; detail goes to reportError only).
    return fromException(request, error, { stage: "get" });
  }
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

    const existing = await prisma.interviewSession.findFirst({
      where: { id, ...(await ownRecords(user.id)) },
      select: { id: true },
    });

    if (!existing) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Session not found",
        status: 404,
      });
    }

    const body = await request.json().catch(() => ({}));
    const { autoPopulatedFields, status, completedAt } = body;

    const data: {
      autoPopulatedFields?: string;
      status?: "IN_PROGRESS" | "STARTED" | "ABANDONED";
    } = {};
    if (typeof autoPopulatedFields === "string")
      data.autoPopulatedFields = autoPopulatedFields;
    else if (
      autoPopulatedFields != null &&
      typeof autoPopulatedFields === "object"
    ) {
      data.autoPopulatedFields = JSON.stringify(autoPopulatedFields);
    }
    if (
      status === "IN_PROGRESS" ||
      status === "STARTED" ||
      status === "ABANDONED"
    ) {
      data.status = status;
    }
    const finishedAt = completedAt == null ? null : new Date(completedAt);
    const validFinish =
      finishedAt && !Number.isNaN(finishedAt.getTime()) ? finishedAt : undefined;
    // A finishing time on its own also says the interview is finished.
    const finishing =
      status === "COMPLETED" || (!data.status && validFinish !== undefined);

    if (Object.keys(data).length === 0 && !finishing) {
      return NextResponse.json({ success: true, sessionId: id });
    }

    const mine = await ownRecords(user.id);
    const saved = await prisma.$transaction(async (tx) => {
      const { count } = await tx.interviewSession.updateMany({
        where: {
          id,
          ...mine,
          // A page left open must not reopen a finished interview.
          ...(data.status
            ? { completedAt: null, status: { not: "COMPLETED" as const } }
            : {}),
        },
        data,
      });
      if (count > 0 && finishing) await completeInterview(tx, id, validFinish);
      return count > 0;
    });
    if (!saved) {
      return apiError(request, {
        code: "CONFLICT",
        message:
          "This interview is already finished, so nothing was changed. Reload the page to see it.",
        status: 409,
      });
    }

    // RA-1246 — first_interview_completed (first-time only)
    if (
      finishing &&
      (await isFirstTime(user.id, "first_interview_completed"))
    ) {
      track(user.id, "first_interview_completed", { sessionId: id }).catch(
        () => {},
      );
    }

    return NextResponse.json({ success: true, sessionId: id });
  } catch (error) {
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
