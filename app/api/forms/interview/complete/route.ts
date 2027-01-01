/**
 * Interview Completion Tracking API
 * POST /api/forms/interview/complete
 * Track interview completion metrics and auto-population statistics
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { InterviewAnalyticsService } from "@/lib/forms/analytics";
import { neverReplayed, withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import { InterviewUnfinishedError } from "@/lib/interview/complete-interview";

/** A figure the page may leave out: from nought to `max`, or null when it is not. */
function figure(value: unknown, max: number): number | null {
  if (value === undefined || value === null) return 0;
  return typeof value === "number" && value >= 0 && value <= max ? value : null;
}

/** The same for a count, which is of whole things. */
function count(value: unknown, max: number): number | null {
  const read = figure(value, max);
  return Number.isInteger(read) ? read : null;
}

/**
 * POST /api/forms/interview/complete
 * Track interview completion and analytics
 */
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

  // RA-1266: finishing twice records it once. Whether it can be finished
  // changes with each answer, so a retry is asked again, not answered from a copy.
  const complete = async (rawBody: string): Promise<NextResponse> => {
    try {
      let body: Record<string, unknown>;
      try {
        body = (rawBody ? JSON.parse(rawBody) : null) ?? {};
      } catch {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid JSON body",
          status: 400,
        });
      }

      const { sessionId } = body;
      if (typeof sessionId !== "string" || !sessionId) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Missing required field: sessionId",
          status: 400,
        });
      }

      const fields = count(body.autoPopulatedFieldsCount, 10_000);
      const confidence = figure(body.averageConfidence, 100);
      const conflicts = count(body.conflictCount, 10_000);
      if (fields === null || confidence === null || conflicts === null) {
        return apiError(request, {
          code: "VALIDATION",
          message:
            "autoPopulatedFieldsCount and conflictCount must be whole numbers, and averageConfidence a number from 0 to 100.",
          status: 400,
        });
      }

      // RA-909: only the caller's own interview is finished. Anything else is
      // not found, so an id never says whether it exists.
      const metrics = await InterviewAnalyticsService.trackSessionCompletion(
        sessionId,
        userId,
        fields,
        confidence,
        conflicts,
      );

      if (!metrics) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Session not found",
          status: 404,
        });
      }

      return NextResponse.json({
        success: true,
        metrics,
      });
    } catch (error) {
      if (error instanceof InterviewUnfinishedError) {
        return apiError(request, {
          code: "CONFLICT",
          message: error.message,
          status: 409,
        });
      }
      return fromException(request, error, { stage: "complete" });
    }
  };
  return withIdempotency(request, userId, async (rawBody) =>
    neverReplayed(await complete(rawBody)),
  );
}
