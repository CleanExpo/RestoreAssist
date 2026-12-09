/**
 * RA-8798: sign the job's SWMS (Safe Work Method Statement).
 *
 * POST /api/inspections/[id]/swms/sign   body: { revision }
 *
 * `revision` names the text the person read (from GET .../swms). One
 * signature per SWMS: a second tap or a second person changes nothing and is
 * told who signed. A text that changed since it was read is refused.
 *
 * Who may sign: the roles that may attest stabilisation (a junior technician
 * may not), with the owner's write reach or as the technician assigned to
 * the job (D-028). Nobody else.
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { applyRateLimit } from "@/lib/rate-limiter";
import { apiError, fromException } from "@/lib/api-errors";
import { assertInspectionAssignedWrite } from "@/lib/auth/assert-tenancy";
import { readSwmsRequestBody } from "@/lib/swms/request-body";
import { buildSwmsView } from "@/lib/swms/swms-view";
import { signJobSwms } from "@/lib/swms/swms-writes";

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(request: NextRequest, { params }: RouteContext) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }
    const userId = session.user.id;
    const rateLimited = await applyRateLimit(request, {
      windowMs: 60_000,
      maxRequests: 20,
      prefix: "swms-sign",
      key: userId,
    });
    if (rateLimited) return rateLimited;

    const { id: inspectionId } = await params;
    const tenancy = await assertInspectionAssignedWrite(session, inspectionId);
    if (!tenancy.ok) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      });
    }

    const revision = (await readSwmsRequestBody(request))?.revision;
    if (typeof revision !== "string" || revision.length === 0) {
      return apiError(request, {
        code: "VALIDATION",
        message: "revision is required: reload the SWMS and sign what you read",
        status: 400,
      });
    }

    const outcome = await signJobSwms(tenancy.data.inspectionManyWhere, {
      inspectionId,
      userId,
      revision,
    });
    if (outcome === null) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      });
    }
    if (outcome === "role_refused") {
      return apiError(request, {
        code: "FORBIDDEN",
        message:
          "Your role cannot sign a SWMS. Ask a technician, manager or the business owner to sign it.",
        status: 403,
      });
    }
    if (outcome === "missing") {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "This job has no SWMS yet. Create it, read it, then sign it.",
        status: 404,
      });
    }
    if (outcome === "out_of_date") {
      return apiError(request, {
        code: "CONFLICT",
        message:
          "The job's hazards have changed since this SWMS was made. Update the SWMS, read it, then sign.",
        status: 409,
      });
    }
    if (outcome === "stale") {
      return apiError(request, {
        code: "CONFLICT",
        message:
          "The SWMS changed after you opened it. Reload it, read it again, then sign.",
        status: 409,
      });
    }

    return NextResponse.json({
      data: await buildSwmsView(session, inspectionId),
      outcome,
    });
  } catch (err) {
    return fromException(request, err, { stage: "inspection-swms-sign" });
  }
}
