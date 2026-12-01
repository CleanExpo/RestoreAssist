/**
 * The job's SWMS (Safe Work Method Statement). RA-1131, reworked by RA-8798.
 *
 * GET  /api/inspections/[id]/swms
 *   The saved SWMS, who signed it, and whether the job's hazards have changed
 *   since. Reads only. It never writes, so opening a SWMS cannot change the
 *   text under a signature.
 *
 * POST /api/inspections/[id]/swms
 *   Create the SWMS from the job's hazards, or update an unsigned one.
 *   Body `{ replaceSignedRevision }` replaces a SIGNED SWMS with a new,
 *   unsigned revision; without it a signed SWMS is refused.
 *
 * Signing is POST /api/inspections/[id]/swms/sign.
 *
 * Reach: GET takes the organisation read reach. POST changes a row, so it
 * takes the owner's write reach plus the technician assigned to the job
 * (D-028), the same reach as the make-safe list.
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { applyRateLimit } from "@/lib/rate-limiter";
import { apiError, fromException } from "@/lib/api-errors";
import {
  assertInspectionAssignedWrite,
  assertInspectionReadable,
  writeWithinInspectionScope,
} from "@/lib/auth/assert-tenancy";
import { generateSwmsDraft } from "@/lib/swms/auto-generator";
import { saveSwmsDraft } from "@/lib/swms/sign-swms";
import { buildSwmsView } from "@/lib/swms/swms-view";

type RouteContext = { params: Promise<{ id: string }> };

function notFound(request: NextRequest) {
  return apiError(request, {
    code: "NOT_FOUND",
    message: "Inspection not found",
    status: 404,
  });
}

export async function GET(request: NextRequest, { params }: RouteContext) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }
    const rateLimited = await applyRateLimit(request, {
      windowMs: 60_000,
      maxRequests: 60,
      prefix: "swms-read",
      key: session.user.id,
    });
    if (rateLimited) return rateLimited;

    const { id: inspectionId } = await params;
    const readable = await assertInspectionReadable(session, inspectionId);
    if (!readable.ok) return notFound(request);

    return NextResponse.json({
      data: await buildSwmsView(session, inspectionId),
    });
  } catch (err) {
    return fromException(request, err, { stage: "inspection-swms-read" });
  }
}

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
      prefix: "swms-write",
      key: userId,
    });
    if (rateLimited) return rateLimited;

    const { id: inspectionId } = await params;
    const tenancy = await assertInspectionAssignedWrite(session, inspectionId);
    if (!tenancy.ok) return notFound(request);

    let body: unknown = {};
    const raw = await request.text();
    if (raw.trim().length > 0) {
      try {
        body = JSON.parse(raw);
      } catch {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid JSON body",
          status: 400,
        });
      }
    }
    const replaceSignedRevision = (body as { replaceSignedRevision?: unknown })
      ?.replaceSignedRevision;
    if (
      replaceSignedRevision !== undefined &&
      (typeof replaceSignedRevision !== "string" ||
        replaceSignedRevision.length === 0)
    ) {
      return apiError(request, {
        code: "VALIDATION",
        message: "replaceSignedRevision must be the revision shown on the page",
        status: 400,
      });
    }

    const contentJson = JSON.stringify(await generateSwmsDraft(inspectionId));

    // D-028: the reach is checked again inside the write, so a reassignment
    // between the check and the write changes 0 rows.
    const outcome = await writeWithinInspectionScope(
      tenancy.data.inspectionManyWhere,
      { updatedAt: new Date() },
      (tx) =>
        saveSwmsDraft(tx, {
          inspectionId,
          contentJson,
          actorUserId: userId,
          replaceSignedRevision,
        }),
    );
    if (outcome === null) return notFound(request);

    if (outcome === "signed") {
      return apiError(request, {
        code: "SIGNED_ROW_REFUSED",
        message:
          "This SWMS is signed and cannot be changed. Make a new revision, then sign it again.",
        status: 409,
      });
    }
    if (outcome === "stale") {
      return apiError(request, {
        code: "CONFLICT",
        message:
          "The SWMS changed while this page was open. Reload it and try again.",
        status: 409,
      });
    }

    return NextResponse.json({
      data: await buildSwmsView(session, inspectionId),
      outcome,
    });
  } catch (err) {
    return fromException(request, err, { stage: "inspection-swms-save" });
  }
}
