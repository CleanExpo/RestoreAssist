/**
 * POST /api/inspections/[id]/on-the-way
 *
 * The technician taps "Text client: on my way". Sends one text from the
 * business's own Twilio number (Voice + Phone + SMS add-on), only when the
 * job's client updates are on and there is a mobile on the job. A double tap
 * within 30 minutes sends once. Writes no job data: only the message log.
 * The job's own business pays, and only when that is the caller's business.
 *
 * Owner, manager or the job's assigned technician (they are the one driving).
 */
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { apiError, fromException } from "@/lib/api-errors";
import { assertInspectionAssignedWrite } from "@/lib/auth/assert-tenancy";
import { canUseOwnerJobActions } from "@/lib/inspections/job-actions";
import { prisma } from "@/lib/prisma";
import { applyRateLimit } from "@/lib/rate-limiter";
import { sendClientText, SUPPRESS_MESSAGE } from "@/lib/sms/client-texts";

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getServerSession(authOptions);
    const { id } = await params;
    const tenancy = await assertInspectionAssignedWrite(session, id);
    if (!tenancy.ok) {
      return tenancy.status === 401
        ? apiError(request, { code: "UNAUTHORIZED", message: "Unauthorized", status: 401 })
        : apiError(request, { code: "NOT_FOUND", message: "Inspection not found", status: 404 });
    }
    const userId = session!.user!.id;
    if (tenancy.data.viaAssignment !== true) {
      const inspection = await prisma.inspection.findUnique({
        where: tenancy.data.inspectionWhere,
        select: { userId: true, technicianId: true },
      });
      // The assigned technician may text even when they also reach the job
      // another way (then the tenancy check reports viaAssignment false).
      if (!inspection || (inspection.technicianId !== userId && !canUseOwnerJobActions({
        role: session!.user!.role,
        callerId: userId,
        ownerId: inspection.userId,
      }))) {
        return apiError(request, {
          code: "FORBIDDEN",
          message: "Only the technician assigned to this job, the owner or a manager can text the client.",
          status: 403,
        });
      }
    }
    const rateLimited = await applyRateLimit(request, {
      windowMs: 60 * 1000,
      maxRequests: 5,
      prefix: "client-text-on-the-way",
      key: userId,
      failClosedOnUpstashError: true, // it spends the client's Twilio credit
    });
    if (rateLimited) return rateLimited;

    const result = await sendClientText({ inspectionId: id, actorUserId: userId, kind: "ON_THE_WAY" });
    switch (result.status) {
      case "SUBMITTED":
        return NextResponse.json({ data: { status: "SUBMITTED", message: "Text handed to Twilio for delivery." } });
      case "ALREADY_SENT":
        return NextResponse.json({ data: { status: "ALREADY_SENT", message: "Already texted in the last 30 minutes." } });
      case "RECENTLY_SENT_OTHER":
        return NextResponse.json({
          data: {
            status: result.status,
            message: "A text went to the previous client on this job less than 30 minutes ago. Try again shortly.",
          },
        });
      case "IN_PROGRESS":
        return NextResponse.json({ data: { status: "IN_PROGRESS", message: "A text is already being sent." } });
      case "UNCONFIRMED":
        return NextResponse.json({
          data: {
            status: "UNCONFIRMED",
            message: "Twilio didn't confirm the text. It may have gone, so it won't be sent again for 30 minutes.",
          },
        });
      case "SUPPRESSED":
        return NextResponse.json({ data: { status: "SUPPRESSED", reason: result.reason, message: SUPPRESS_MESSAGE[result.reason] } });
      default:
        return apiError(request, { code: "UPSTREAM_FAILED", message: "The text could not be sent. Try again.", status: 502 });
    }
  } catch (error) {
    return fromException(request, error, { stage: "client-text-on-the-way" });
  }
}
