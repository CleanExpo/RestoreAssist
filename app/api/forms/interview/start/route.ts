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
import { ownRecords } from "@/lib/auth/own-records";
import {
  askedQuestions,
  currentAnswers,
  interviewProgress,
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
      const mine = resumeId ? await ownRecords(user.id) : null;
      const resumed =
        resumeId && mine
          ? await prisma.$transaction(async (tx) => {
              const found = await lockInterview(tx, resumeId, mine);
              // Opening it again is how someone carries on with one they abandoned.
              if (found?.status !== "ABANDONED" || found.formTemplateId !== formTemplateId) {
                return found;
              }
              await tx.interviewSession.update({
                where: { id: resumeId },
                data: { status: "IN_PROGRESS", abandonedAt: null },
              });
              return { ...found, status: "IN_PROGRESS" as const };
            })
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

      // Use the tiered questions directly - they're already filtered by userTierLevel
      const filteredTieredQuestions = questionResponse.tieredQuestions;
      const allQuestions = Object.values(filteredTieredQuestions).flat();
      const totalAvailable = allQuestions.length;

      if (totalAvailable === 0) {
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
      }

      // Also says which questions this interview was made of.
      const standardsReferences =
        resumed?.standardsReferences ?? questionsRecord(allQuestions);
      const userTierLevel =
        resumed?.userTierLevel ?? user.interviewTier ?? "STANDARD";
      const progress = interviewProgress(
        {
          standardsReferences,
          totalQuestionsAsked: resumed?.totalQuestionsAsked ?? totalAvailable,
          userTierLevel,
        },
        currentAnswers(resumed?.answers ?? null, resumed?.responses ?? []),
      );

      // Ensure tier1 has questions, otherwise use first questions from all tiers
      const tier1Questions =
        filteredTieredQuestions.tier1.length > 0
          ? filteredTieredQuestions.tier1
          : allQuestions.slice(0, Math.min(5, allQuestions.length));

      // Return response with Tier 1 questions (always shown first)
      const reply = (sessionId: string) => ({
        success: true,
        sessionId,
        estimatedDuration: questionResponse.estimatedDurationMinutes,
        totalQuestions: progress.total,
        currentTier: 1,
        questions: tier1Questions,
        tieredQuestions: filteredTieredQuestions,
        standardsCovered: questionResponse.standardsCovered || [],
        message: `Starting guided interview. Tier 1: ${tier1Questions.length} essential questions. Estimated time: ${questionResponse.estimatedDurationMinutes} minutes.`,
      });
      if (resumed) return neverReplayed(NextResponse.json(reply(resumed.id)));

      // Create interview session in database (optionally linked to a report).
      // The answer to a retry is saved with it, so a retry after any failure
      // finds this interview and never starts a second one.
      const keyResult = getIdempotencyKey(request);
      const key = keyResult.ok ? keyResult.key : null;
      const started = await prisma.$transaction(async (tx) => {
        const created = await tx.interviewSession.create({
          data: {
            userId: user.id,
            formTemplateId,
            reportId: linkedReportId ?? undefined,
            status: "STARTED",
            userTierLevel,
            technicianExperience: experienceLevel || "experienced",
            estimatedTimeMinutes: questionResponse.estimatedDurationMinutes,
            totalQuestionsAsked: progress.total,
            standardsReferences,
          },
        });
        const answer = reply(created.id);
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
