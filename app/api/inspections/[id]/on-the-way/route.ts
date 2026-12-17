/**
 * POST /api/inspections/[id]/on-the-way
 *
 * The technician taps "Text client: on my way". Sends one text from the
 * business's own Twilio number (Voice + Phone + SMS add-on), only when the
 * job's client updates are on and there is a mobile on the job. A double tap
 * within 30 minutes sends once. Writes no job data: only the message log.
 * The job's own business pays, and only when that is the caller's business.
 *
 * The assigned technician (they are the one driving), the job's owner, or a
 * manager who can edit the job. Opening a colleague's job is not enough (D-023).
 */
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { apiError, fromException } from "@/lib/api-errors";
import { assertInspectionAssignedWrite, assertInspectionReadable } from "@/lib/auth/assert-tenancy";
import { canUseOwnerJobActions } from "@/lib/inspections/job-actions";
import { prisma } from "@/lib/prisma";
import type { Prisma } from "@prisma/client";
import { applyRateLimit } from "@/lib/rate-limiter";
import { sendClientText, SUPPRESS_MESSAGE } from "@/lib/sms/client-texts";

const NOT_ALLOWED =
  "Only the technician assigned to this job, its owner, or a manager who can edit it can text the client.";

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getServerSession(authOptions);
    const { id } = await params;
    const tenancy = await assertInspectionAssignedWrite(session, id);
    if (!tenancy.ok) {
      // A colleague who can open the job is told why; anyone else gets the
      // same answer as for a job that does not exist.
      if (tenancy.status === 404 && (await assertInspectionReadable(session, id)).ok) {
        return apiError(request, { code: "FORBIDDEN", message: NOT_ALLOWED, status: 403 });
      }
      return tenancy.status === 401
        ? apiError(request, { code: "UNAUTHORIZED", message: "Unauthorized", status: 401 })
        : apiError(request, { code: "NOT_FOUND", message: "Inspection not found", status: 404 });
    }
    const userId = session!.user!.id;
    // What let this caller text, checked again when the text is about to go.
    let scope: Prisma.InspectionWhereInput = tenancy.data.inspectionManyWhere;
    if (tenancy.data.viaAssignment !== true) {
      const inspection = await prisma.inspection.findUnique({
        where: tenancy.data.inspectionWhere,
        select: { userId: true, technicianId: true },
      });
      // The assigned technician may text even when they also reach the job
      // another way (then the tenancy check reports viaAssignment false).
      const ownerActions = Boolean(inspection) && canUseOwnerJobActions({
        role: session!.user!.role,
        callerId: userId,
        ownerId: inspection!.userId,
      });
      if (!inspection || (inspection.technicianId !== userId && !ownerActions)) {
        return apiError(request, {
          code: "FORBIDDEN",
          message: NOT_ALLOWED,
          status: 403,
        });
      }
      if (!ownerActions) scope = { AND: [scope, { technicianId: userId }] };
    }
    const rateLimited = await applyRateLimit(request, {
      windowMs: 60 * 1000,
      maxRequests: 5,
      prefix: "client-text-on-the-way",
      key: userId,
      failClosedOnUpstashError: true, // it spends the client's Twilio credit
    });
    if (rateLimited) return rateLimited;

    const result = await sendClientText({ inspectionId: id, actorUserId: userId, scope, kind: "ON_THE_WAY" });
    switch (result.status) {
      case "SUBMITTED":
        return NextResponse.json({ data: { status: "SUBMITTED", message: "Text handed to Twilio for delivery." } });
      case "ALREADY_SENT":
        return NextResponse.json({ data: { status: "ALREADY_SENT", message: "Already texted in the last 30 minutes." } });
      case "RECENTLY_SENT_OTHER":
        return NextResponse.json({
          data: {
            status: result.status,
            message: "A text went to a different client or number on this job less than 30 minutes ago. Try again shortly.",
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
