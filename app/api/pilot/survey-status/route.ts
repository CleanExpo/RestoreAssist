/**
 * Pilot Survey Status
 *
 * GET /api/pilot/survey-status
 *   Returns whether the authenticated technician has already answered or
 *   closed the CLAIM-005 ease-of-use survey. Used by the survey UI to decide
 *   whether to show the prompt.
 *
 *   Response:
 *     { hasResponded: boolean, responseCount: number }
 *
 * No body required — user is identified from session.
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import { SURVEY_DISMISSED } from "@/lib/nir-pilot-measurement";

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

    const count = await prisma.pilotObservation.count({
      where: {
        claimId: "CLAIM-005",
        observationType: { in: ["technician_survey", SURVEY_DISMISSED] },
        recordedByUserId: session.user.id,
      },
    });

    return NextResponse.json({
      hasResponded: count > 0,
      responseCount: count,
    });
  } catch (error) {
    return fromException(request, error, { stage: "survey-status" });
  }
}
