/**
 * Start Interview Endpoint
 * POST /api/forms/interview/start
 *
 * Initiates a guided interview session
 * Returns initial questions organized by tier
 */

import { NextRequest, NextResponse } from "next/server";
import type { SubscriptionTier } from "@/lib/interview/types";
import { getServerSession } from "next-auth/next";
import { authOptions } from "@/lib/auth";
import {
  QuestionGenerationEngine,
} from "@/lib/interview";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
  completeIdempotentSuccessInTransaction,
  getIdempotencyKey,
  neverReplayed,
  withIdempotency,
} from "@/lib/idempotency";
import { lockInterview } from "@/lib/interview/complete-interview";
import { apiError, fromException } from "@/lib/api-errors";
import { canLinkRecord } from "@/lib/auth/assert-tenancy";
import { readOptionalBodyId } from "@/lib/auth/body-id";
import {
  askedQuestions,
  currentAnswers,
  interviewForPage,
  interviewProgress,
  ownAsPageAsks,
  questionsRecord,
} from "@/lib/interview/saved-answers";

/** The kinds of job an interview can be started for, by every name in use. */
const JOB_TYPES = [
  "WATER_DAMAGE",
  "FIRE_DAMAGE",
  "MOULD_REMEDIATION",
  "STORM_DAMAGE",
  "MOLD",
  "FIRE",
];
const EXPERIENCE_LEVELS = ["novice", "experienced", "expert"];

/** What is wrong with the details an interview is started with, if anything. */
function detailsProblem(body: Record<string, unknown>): string | null {
  const given = (value: unknown) => value !== undefined && value !== null && value !== "";
  const { jobType, postcode, experienceLevel } = body;
  if (given(jobType) && !JOB_TYPES.includes(jobType as string)) {
    return "That is not a kind of job an interview can be started for.";
  }
  if (given(postcode) && !(typeof postcode === "string" && /^\d{4}$/.test(postcode))) {
    return "The postcode must be four digits.";
  }
  if (given(experienceLevel) && !EXPERIENCE_LEVELS.includes(experienceLevel as string)) {
    return "experienceLevel must be novice, experienced or expert.";
  }
  return null;
}

/** The form was archived while the interview was being started. */
class TemplateGoneError extends Error {}

/** Another attempt took over this one's key, so this one saves nothing. */
class AttemptReplacedError extends Error {}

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

  // RA-1266: starting an interview creates a session row — prevent
  // orphaned duplicate sessions on retry.
  return withIdempotency(request, userId, async (rawBody) => {
    try {
      const user = await prisma.user.findUnique({
        where: { id: userId },
        include: { subscriptionTier: true },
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
        body = (rawBody ? JSON.parse(rawBody) : null) ?? {};
      } catch {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid JSON body",
          status: 400,
        });
      }
      const { formTemplateId, jobType, postcode, experienceLevel, reportId } =
        body;

      if (typeof formTemplateId !== "string" || !formTemplateId) {
        return apiError(request, {
          code: "VALIDATION",
          message: "formTemplateId is required",
          status: 400,
        });
      }

      const badDetails = detailsProblem(body);
      if (badDetails) {
        return apiError(request, {
          code: "VALIDATION",
          message: badDetails,
          status: 400,
        });
      }

      // RA-8887 (same kind as RA-8886): reportId comes from the body and is
      // stored on a real foreign key. The caller must be able to link to that
      // report before a session row is written.
      const reportRef = readOptionalBodyId(reportId, "reportId");
      if (!reportRef.ok) {
        return apiError(request, {
          code: "VALIDATION",
          message: reportRef.message,
          status: 400,
        });
      }
      const linkedReportId = reportRef.id;
      if (
        linkedReportId &&
        !(await canLinkRecord(session, "report", linkedReportId))
      ) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Report not found",
          status: 404,
        });
      }

      // Carrying on: the questions this interview started with, whatever job
      // type the link names, and no second interview.
      const resumeRef = readOptionalBodyId(
        body.resumeSessionId,
        "resumeSessionId",
      );
      if (!resumeRef.ok) {
        return apiError(request, {
          code: "VALIDATION",
          message: resumeRef.message,
          status: 400,
        });
      }
      const resumeId = resumeRef.id;
      // Only looked at here. It is opened again once everything it needs is
      // there, so one that cannot be opened is left as it was.
      const resumed = resumeId
        ? await prisma.$transaction((tx) => lockInterview(tx, resumeId, user.id))
        : null;
      if (resumeId && !resumed) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Interview session not found",
          status: 404,
        });
      }

      if (resumed && resumed.formTemplateId !== formTemplateId) {
        return apiError(request, {
          code: "VALIDATION",
          message: "This interview was started from a different form.",
          status: 400,
        });
      }

      // Get form template — scope to the caller's own templates or shared
      // system templates so a crafted formTemplateId cannot bind an
      // InterviewSession to another tenant's private template (IDOR).
      const formTemplate = await prisma.formTemplate.findFirst({
        where: {
          id: formTemplateId,
          OR: [{ userId: session.user.id }, { isSystemTemplate: true }],
          // RA-7957: an archived template starts no new interviews.
          ...(resumed ? {} : { isActive: true }),
        },
      });

      if (!formTemplate) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Form template not found",
          status: 404,
        });
      }

      // Create interview context
      const context = {
        formTemplateId,
        jobType: jobType || "WATER_DAMAGE",
        postcode,
        userId: user.id,
        userTierLevel: (user.interviewTier?.toLowerCase() ||
          "standard") as SubscriptionTier,
        questionIds:
          (resumed && askedQuestions(resumed.standardsReferences)) || undefined,
      };

      // Generate questions (already filtered by tier in QuestionGenerationEngine)
      let questionResponse;
      try {
        questionResponse = QuestionGenerationEngine.generateQuestions(context);
      } catch (err) {
        return apiError(request, {
          code: "INTERNAL",
          message: "Failed to generate questions for your subscription tier",
          status: 500,
          err,
          stage: "generateQuestions",
          context: { userId: user.id, jobType: context.jobType },
        });
      }

      // Use the tiered questions directly - they're already filtered by userTierLevel.
      // The business's own questions come last. They are waited for, so they
      // have to be asked.
      const askedWith = (own: NonNullable<typeof resumed>["ownQuestions"] | undefined) => {
        const tiered = { ...questionResponse.tieredQuestions };
        const theirs = ownAsPageAsks(own);
        if (theirs.length > 0) tiered.tier4 = [...tiered.tier4, ...theirs];
        const all = Object.values(tiered).flat();
        return {
          tiered,
          all,
          duration: QuestionGenerationEngine.estimateDuration(all.length),
        };
      };
      const asks = askedWith(resumed?.ownQuestions);
      const allQuestions = asks.all;
      const totalAvailable = allQuestions.length;

      const nothingToAsk = () => {
        // Safer than 500 — the client renders "Please check your subscription tier"
        // on 4xx, and this exact shape lets the dashboard show a real message.
        // Preserved bespoke shape: client branches on top-level `code` + `tier`.
        console.warn(
          "[interview/start] zero questions generated for user",
          user.id,
          { tier: user.interviewTier, jobType: context.jobType },
        );
        return NextResponse.json(
          {
            error:
              "No interview questions available for your subscription tier and job type.",
            code: "NO_QUESTIONS_FOR_TIER",
            tier: user.interviewTier,
            jobType: context.jobType,
          },
          { status: 422 },
        );
      };
      if (totalAvailable === 0) return nothingToAsk();

      // Also says which questions this interview was made of.
      const standardsReferences = questionsRecord(allQuestions);
      const userTierLevel = user.interviewTier ?? "STANDARD";
      const progress = interviewProgress(
        { standardsReferences, totalQuestionsAsked: totalAvailable, userTierLevel },
        currentAnswers(null, []),
      );

      // Return response with Tier 1 questions (always shown first)
      const reply = (
        interview: Parameters<typeof interviewForPage>[0],
        total: number,
        { tiered, all, duration }: typeof asks,
      ) => {
        // Ensure tier1 has questions, otherwise use first questions from all tiers
        const tier1 = tiered.tier1.length > 0 ? tiered.tier1 : all.slice(0, 5);
        return {
          success: true,
          sessionId: interview.id,
          session: interviewForPage(interview),
          estimatedDuration: duration,
          totalQuestions: total,
          currentTier: 1,
          questions: tier1,
          tieredQuestions: tiered,
          standardsCovered: questionResponse.standardsCovered || [],
          message: `Starting guided interview. Tier 1: ${tier1.length} essential questions. Estimated time: ${duration} minutes.`,
        };
      };
      if (resumed) {
        const opened = await prisma.$transaction(async (tx) => {
          const now = await lockInterview(tx, resumed.id, user.id);
          // Opening it again is how someone carries on with one they abandoned.
          if (now?.status !== "ABANDONED") return now;
          // Its last question can have been withdrawn since it was looked at.
          if (askedWith(now.ownQuestions).all.length === 0) return now;
          await tx.interviewSession.update({
            where: { id: now.id },
            data: { status: "IN_PROGRESS", abandonedAt: null },
          });
          return { ...now, status: "IN_PROGRESS" as const };
        });
        if (!opened) {
          return apiError(request, {
            code: "NOT_FOUND",
            message: "Interview session not found",
            status: 404,
          });
        }
        const askedNow = askedWith(opened.ownQuestions);
        if (askedNow.all.length === 0) return nothingToAsk();
        const { total } = interviewProgress(
          opened,
          currentAnswers(opened.answers, opened.responses),
        );
        // The questions and the count come from the same reading of it.
        return neverReplayed(
          NextResponse.json(reply(opened, total, askedNow)),
        );
      }

      // Create interview session in database (optionally linked to a report).
      // The answer to a retry is saved with it, so a retry after any failure
      // finds this interview and never starts a second one.
      const keyResult = getIdempotencyKey(request);
      const key = keyResult.ok ? keyResult.key : null;
      const started = await prisma.$transaction(async (tx) => {
        // Held until this is saved, so archiving the form waits for it or stops it.
        const inUse = await tx.$queryRaw<{ id: string }[]>(
          Prisma.sql`SELECT "id" FROM "FormTemplate" WHERE "id" = ${formTemplateId} AND "isActive" FOR SHARE`,
        );
        if (inUse.length === 0) throw new TemplateGoneError();
        const created = await tx.interviewSession.create({
          data: {
            userId: user.id,
            formTemplateId,
            reportId: linkedReportId ?? undefined,
            status: "STARTED",
            userTierLevel,
            technicianExperience: experienceLevel || "experienced",
            estimatedTimeMinutes: asks.duration,
            totalQuestionsAsked: progress.total,
            standardsReferences,
          },
        });
        const answer = reply({ ...created, responses: [] }, progress.total, asks);
        if (
          key &&
          !(await completeIdempotentSuccessInTransaction({
            tx,
            scope: userId,
            key,
            method: request.method,
            path: request.nextUrl.pathname,
            rawBody,
            responseBody: JSON.stringify(answer),
          }))
        ) {
          throw new AttemptReplacedError();
        }
        return answer;
      });

      return NextResponse.json(started, {
        headers: key
          ? { "X-RestoreAssist-Idempotency-Completed-In-Transaction": "true" }
          : {},
      });
    } catch (error) {
      if (error instanceof TemplateGoneError) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Form template not found",
          status: 404,
        });
      }
      if (error instanceof AttemptReplacedError) {
        return neverReplayed(
          apiError(request, {
            code: "CONFLICT",
            message: "This interview is already being started. Try again in a moment.",
            status: 409,
          }),
        );
      }
      // RA-786: do not leak error.message to clients.
      return fromException(request, error, { stage: "start" });
    }
  }, { successCompletedInHandler: "when-marked" });
}
