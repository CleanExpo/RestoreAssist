/**
 * Answer Submission Endpoint
 * POST /api/forms/interview/answer
 *
 * Submits an answer to the current interview question
 * Returns the next question or completion status
 */

import { NextRequest, NextResponse } from "next/server";
import type { QuestionType } from "@prisma/client";
import { getServerSession } from "next-auth/next";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { neverReplayed, withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import { INTERVIEW_QUESTION_LIBRARY } from "@/lib/interview/question-templates";
import { answerProblem, storeAnswer } from "@/lib/interview/answer-value";
import {
  ABANDONED_MESSAGE,
  completeInterview,
  lockInterview,
} from "@/lib/interview/complete-interview";
import { sameAnswerTo } from "@/lib/interview/conditions";
import type { Question } from "@/lib/interview/types";
import {
  FOLLOW_UP_ID,
  askedQuestions,
  currentAnswers,
  interviewForPage,
  interviewProgress,
  savedAnswers,
  stillApplies,
} from "@/lib/interview/saved-answers";

type AnsweredQuestion = Pick<Question, "text" | "type" | "options" | "range">;

/** The question being answered, or null when there is no such question. */
async function findQuestion(id: string): Promise<AnsweredQuestion | null> {
  const standard = INTERVIEW_QUESTION_LIBRARY.find((q) => q.id === id);
  if (standard) return standard;
  const own = await prisma.interviewQuestion.findFirst({
    where: { id, isActive: true },
    select: { text: true, type: true },
  });
  return own && { text: own.text, type: own.type.toLowerCase() as Question["type"] };
}

/** An AI follow-up somebody accepted. It brings its own question with it. */
function followUp(id: string, text: unknown): AnsweredQuestion | null {
  return FOLLOW_UP_ID.test(id) &&
    typeof text === "string" &&
    text.trim() !== "" &&
    text.length <= 2_000
    ? { text: `AI follow-up: ${text.trim()}`, type: "text" }
    : null;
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

  // RA-1266: a retry must not insert the answer twice. The same answer again
  // changes nothing, so a retry is read again rather than answered from a copy.
  const save = async (rawBody: string): Promise<NextResponse> => {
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
      // The answer this one corrects, as the page last saw it. None is a first answer.
      const replaces: unknown = body?.replaces ?? null;
      // Something else is typed on the page and not saved, so this is not the end.
      const moreToSave = body?.moreToSave === true;

      if (
        typeof sessionId !== "string" ||
        !sessionId ||
        typeof questionId !== "string" ||
        !questionId ||
        answer === undefined ||
        (replaces !== null && typeof replaces !== "string")
      ) {
        return apiError(request, {
          code: "VALIDATION",
          message: "sessionId, questionId and answer are required",
          status: 400,
        });
      }

      const extra = followUp(questionId, body?.followUpQuestion);
      const question = extra ?? (await findQuestion(questionId));

      const saved = await prisma.$transaction(async (tx) => {
        const interview = await lockInterview(tx, sessionId, user.id);
        if (!interview) return "missing" as const;

        const asked = askedQuestions(interview.standardsReferences);
        if (!question || (!extra && !asked?.has(questionId))) {
          return "not asked" as const;
        }
        const problem = answerProblem(question, answer);
        if (problem) return { problem } as const;

        const before = currentAnswers(interview.answers, interview.responses);
        const earlier = before.get(questionId);
        // One saved that is no answer to its question is corrected by any that is.
        const repeated =
          earlier &&
          !answerProblem(question, earlier.answer) &&
          sameAnswerTo(question.type, earlier.answer, answer);
        // An id is one follow-up's: the words it was asked in are part of the answer.
        if (extra && earlier && earlier.questionText !== question.text) {
          return "another follow-up" as const;
        }
        // Another page can have ruled this question out, or ended the interview.
        if (!repeated && interview.status === "ABANDONED") return "abandoned" as const;
        if (!repeated && !extra && !stillApplies(questionId, before)) {
          return "ruled out" as const;
        }
        // A slow request, or a page left open, must not undo a correction it
        // never saw. The same answer again is a retry, and changes nothing.
        if (earlier && !repeated && earlier.revision !== replaces) {
          return { newer: earlier, session: interviewForPage(interview) } as const;
        }
        // Said again to one that was abandoned since: it is saved already.
        if (interview.status === "ABANDONED") {
          return {
            done: null,
            progress: interviewProgress(interview, before),
            revision: earlier?.revision ?? "",
            status: interview.status,
            session: interviewForPage(interview),
          };
        }

        const answers = savedAnswers(interview.answers);
        // "Yes" again to one saved as true changes nothing, not even that.
        const kept = repeated ? earlier.answer : answer;
        if (!extra) answers[questionId] = kept;
        const stored = JSON.stringify(answers);
        let responses = interview.responses;
        let revision = earlier?.revision ?? "";
        if (!repeated || !responses.some((r) => r.questionId === questionId)) {
          // A changed answer replaces the earlier one.
          await tx.interviewResponse.deleteMany({
            where: { interviewSessionId: sessionId, questionId },
          });
          const response = await tx.interviewResponse.create({
            data: {
              interviewSessionId: sessionId,
              questionId,
              questionText: question.text,
              answerValue: storeAnswer(kept),
              answerType: question.type.toUpperCase() as QuestionType,
              answeredAt: new Date(),
            },
          });
          revision = response.id;
          responses = [
            ...responses.filter((r) => r.questionId !== questionId),
            response,
          ];
        }

        const after = currentAnswers(stored, responses);
        const progress = interviewProgress(interview, after);
        // A finished interview stays finished when an answer is corrected, as
        // long as every question it now asks has an answer. Saying one again
        // never finishes it: another page can have more to save since.
        // An older one finished with questions open is only finished by the last
        // of them, and not while there is more to save.
        const wasFinished = interview.status === "COMPLETED";
        const wasWhole = wasFinished && interviewProgress(interview, before).finished;
        const finished = progress.finished && (wasWhole || (!moreToSave && !repeated));

        await tx.interviewSession.update({
          where: { id: sessionId },
          data: {
            answers: stored,
            totalAnswersGiven: progress.answered,
            // Which questions apply can change with every answer.
            totalQuestionsAsked: progress.total,
            ...(finished ? {} : { status: "IN_PROGRESS" as const, completedAt: null }),
          },
        });
        const done =
          finished && !wasFinished
            ? await completeInterview(tx, sessionId, user.id)
            : null;
        const status = finished ? ("COMPLETED" as const) : ("IN_PROGRESS" as const);
        return {
          done,
          progress,
          revision,
          status,
          session: interviewForPage({
            ...interview,
            answers: stored,
            responses,
            status,
            completedAt: done?.interview.completedAt ?? (finished ? interview.completedAt : null),
          }),
        };
      });

      if (saved === "missing") {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Interview session not found",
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
      if (
        saved === "not asked" ||
        saved === "ruled out" ||
        saved === "another follow-up" ||
        "problem" in saved
      ) {
        return apiError(request, {
          code: "VALIDATION",
          message:
            saved === "not asked"
              ? "That question is no longer part of the interview. Nothing was saved."
              : saved === "ruled out"
                ? "Another answer has changed, so that question no longer applies. Nothing was saved. Reload the page to carry on."
                : saved === "another follow-up"
                  ? "This was already saved as the answer to another follow-up. Nothing was saved."
                  : `${saved.problem} Nothing was saved.`,
          status: 422,
        });
      }
      if ("newer" in saved && saved.newer) {
        // The page shows both, and can send its own again to replace this one.
        const { answer: current, revision } = saved.newer;
        const refusal = apiError(request, {
          code: "CONFLICT",
          message:
            "This question already has a different answer, so yours was not saved.",
          status: 409,
        });
        return NextResponse.json(
          { ...(await refusal.json()), current: { answer: current, revision }, session: saved.session },
          { status: 409 },
        );
      }
      saved.done?.afterSave();

      return NextResponse.json({
        success: true,
        sessionId,
        totalAnswered: saved.progress.answered,
        totalQuestions: saved.progress.total,
        progressPercentage: saved.progress.percentage,
        sessionStatus: saved.status,
        revision: saved.revision,
        session: saved.session,
        message: "Answer recorded successfully",
      });
    } catch (error) {
      // RA-786: do not leak error.message to clients
      return fromException(request, error, { stage: "answer" });
    }
  };
  return withIdempotency(request, userId, async (rawBody) =>
    neverReplayed(await save(rawBody)),
  );
}
