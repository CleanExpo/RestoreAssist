/**
 * POST /api/inspections/[id]/sign
 *
 * Captures e-signature sign-off for an inspection (RA-269).
 * Under the Australian Electronic Transactions Act 1999, a typed name + intent
 * constitutes a valid electronic signature.
 *
 * Body: {
 *   signatoryName: string   // Full name of person signing
 *   signatureUrl?: string   // Optional Supabase Storage URL for drawn SVG/PNG signature
 *   role?: string           // e.g. "Lead Technician", "Site Supervisor"
 * }
 *
 * Returns: { signedAt, signedByName, signatureUrl }
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { verifyAdminFromDb } from "@/lib/admin-auth";
import {
  assertInspectionAssignedWrite,
  assertInspectionTenancy,
} from "@/lib/auth/assert-tenancy";
import { withIdempotency } from "@/lib/idempotency";
import { onNextAction } from "@/lib/lifecycle/subscribers/next-action";
import { apiError, fromException } from "@/lib/api-errors";
import { InspectionStatus } from "@prisma/client";
import { SIGN_OFF_INSPECTION_STATUSES } from "@/lib/inspections/active-status";

interface RouteParams {
  params: Promise<{ id: string }>;
}

export async function POST(request: NextRequest, { params }: RouteParams) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  }
  const userId = session.user.id;
  const { id: inspectionId } = await params;

  // RA-1266: signature is a terminal electronic-signing event. The CAS
  // already prevents a double-sign at the DB layer, but idempotency
  // returns the original success response on retry instead of "already
  // signed" 409, which is cleaner for the client.
  return withIdempotency(request, userId, async (rawBody) => {
    try {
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
      const { signatoryName, signatureUrl, role } = body as {
        signatoryName?: string;
        signatureUrl?: string;
        role?: string;
      };

      if (!signatoryName?.trim()) {
        return apiError(request, {
          code: "VALIDATION",
          message: "signatoryName is required",
          status: 400,
        });
      }

      const displayName = role
        ? `${signatoryName.trim()} (${role.trim()})`
        : signatoryName.trim();

      // The office's reach, plus the technician assigned to the job (D-028):
      // the office books the job and the technician on site signs it off.
      // The returned filter re-checks that reach inside the update itself.
      const write = await assertInspectionAssignedWrite(session, inspectionId);
      if (!write.ok) {
        return apiError(request, {
          code: write.status === 401 ? "UNAUTHORIZED" : "NOT_FOUND",
          message: write.status === 401 ? "Unauthorized" : "Inspection not found",
          status: write.status === 401 ? 401 : 404,
        });
      }

      const signedAt = new Date();

      // Atomic CAS — updateMany with signedAt: null prevents double-signature TOCTOU race
      const result = await prisma.inspection.updateMany({
        where: {
          ...write.data.inspectionManyWhere,
          ...({ signedAt: null } as any),
          status: {
            in: [...SIGN_OFF_INSPECTION_STATUSES],
          },
        },
        data: {
          ...({
            signedAt,
            signedByName: displayName,
            signatureUrl: signatureUrl?.trim() || null,
            status: "SUBMITTED",
            submittedAt: signedAt,
          } as any),
        },
      });

      if (result.count > 0) {
        // P1 #11.1 — fire-and-forget next-action nudge (CLAUDE.md rule #13).
        // Idempotent on (inspectionId, status) so duplicate dispatches across
        // submit/sign converge to a single notification.
        void onNextAction(inspectionId, InspectionStatus.SUBMITTED).catch(
          (err) => console.error("[next-action] SUBMITTED nudge failed:", err),
        );
      }

      if (result.count === 0) {
        // Distinguish "not found" from "already signed" for correct HTTP status
        const exists = await prisma.inspection.findFirst({
          where: write.data.inspectionManyWhere,
          select: { id: true, status: true, signedAt: true },
        });
        if (!exists) {
          return apiError(request, {
            code: "NOT_FOUND",
            message: "Inspection not found",
            status: 404,
          });
        }
        return apiError(request, {
          code: "CONFLICT",
          message: exists.signedAt
            ? "Inspection has already been signed. Contact admin to reset."
            : `Inspection cannot be signed while in ${exists.status} status. Complete processing first.`,
          status: 409,
        });
      }

      return NextResponse.json({
        success: true,
        signedAt,
        signedByName: displayName,
        signatureUrl: signatureUrl?.trim() || null,
        status: "SUBMITTED",
      });
    } catch (error) {
      return fromException(request, error, { stage: "sign-post" });
    }
  });
}

/**
 * DELETE /api/inspections/[id]/sign
 *
 * Resets the e-signature (admin-only). Allows re-signing after error.
 *
 * `verifyAdminFromDb` proves the caller is an ADMIN, not *which* tenant's
 * admin, and every self-serve signup becomes the ADMIN of its own
 * organisation. On its own it therefore authorises clearing any tenant's
 * e-signature by id, destroying the Electronic Transactions Act 1999 evidence
 * the POST above exists to create. The tenancy assertion is what binds the
 * caller to the inspection; the admin check only gates the capability.
 */
export async function DELETE(_request: NextRequest, { params }: RouteParams) {
  try {
    const session = await getServerSession(authOptions);
    const auth = await verifyAdminFromDb(session);
    if (auth.response) return auth.response;

    const { id: inspectionId } = await params;

    const tenancy = await assertInspectionTenancy(session, inspectionId);
    if (!tenancy.ok) {
      return NextResponse.json(
        { error: tenancy.reason },
        { status: tenancy.status },
      );
    }

    await prisma.inspection.updateMany({
      where: { id: inspectionId, userId: tenancy.data.userId },
      data: { signedAt: null, signedByName: null, signatureUrl: null } as any,
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    return fromException(_request, error, { stage: "sign-delete" });
  }
}
