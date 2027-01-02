import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import { readOptionalBodyId } from "@/lib/auth/body-id";
import { resolveInspectionWrite } from "@/lib/auth/assert-tenancy";
import { ownRecords } from "@/lib/auth/own-records";
import {
  linkInspectionToReport,
  userOwnsClient,
} from "@/lib/canonical/link-report-inspection";
import { isValidInsurerId } from "@/lib/insurer-profiles";
import { sanitizeString } from "@/lib/sanitize";

/** Rolls the change back when the job is not the caller's to change any more. */
class JobNotSavedError extends Error {}

/**
 * PATCH /api/inspections/[id]/canonical — V1 Phase 3 spine updates.
 * Body: { clientId?, reportId?, claimNumber?, insurerTemplateId? }
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    const { id } = await params;
    const tenancy = await resolveInspectionWrite(session, id);
    if (!tenancy.ok) {
      return apiError(request, {
        code:
          tenancy.status === 401
            ? "UNAUTHORIZED"
            : tenancy.status === 403
              ? "FORBIDDEN"
              : "NOT_FOUND",
        message: tenancy.reason,
        status: tenancy.status,
      });
    }
    const userId = session!.user!.id;
    const body = (await request.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;

    // RA-8886: validate every body-supplied id BEFORE any write, then write
    // once inside one transaction. A client the caller does not own, or an
    // invalid insurer template, must leave nothing saved, the report link
    // included.
    // A malformed id (a number, boolean or object) is refused, never read
    // as "no link". null or "" clears the client; an absent field leaves it.
    const reportRef = readOptionalBodyId(body.reportId, "reportId");
    const clientRef = readOptionalBodyId(body.clientId, "clientId");
    for (const ref of [reportRef, clientRef]) {
      if (!ref.ok) {
        return apiError(request, {
          code: "VALIDATION",
          message: ref.message,
          status: 400,
        });
      }
    }
    const reportId = (reportRef.ok && reportRef.id) || "";
    const requestedClientId = !clientRef.ok
      ? undefined
      : clientRef.id === null
        ? ""
        : clientRef.id;

    const data: Record<string, unknown> = {};

    if (requestedClientId !== undefined) {
      if (requestedClientId) {
        // The same rule linkInspectionToReport applies inside the transaction.
        if (!(await userOwnsClient(prisma, userId, requestedClientId))) {
          return apiError(request, {
            code: "NOT_FOUND",
            message: "Client not found",
            status: 404,
          });
        }
        data.clientId = requestedClientId;
      } else {
        data.clientId = null;
      }
    }

    if (typeof body.claimNumber === "string") {
      data.claimNumber = sanitizeString(body.claimNumber.trim(), 120) || null;
    }

    if (typeof body.insurerTemplateId === "string") {
      const tid = body.insurerTemplateId.trim();
      if (tid && !isValidInsurerId(tid)) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid insurerTemplateId",
          status: 400,
        });
      }
      data.insurerTemplateId = tid || null;
      if (tid) {
        const dbProfile = await prisma.insurerProfile.findFirst({
          where: { slug: tid, isActive: true },
          select: { id: true },
        });
        data.insurerProfileId = dbProfile?.id ?? null;
      } else {
        data.insurerProfileId = null;
      }
    }

    const writeOutcome = await prisma.$transaction(async (tx) => {
      if (reportId) {
        const linked = await linkInspectionToReport(tx, {
          inspectionId: id,
          reportId,
          userId,
          clientId: requestedClientId,
        });
        if (!linked.linked) return { refused: true as const };
      }
      if (Object.keys(data).length > 0) {
        const saved = await tx.inspection.updateMany({
          where: { id, ...(await ownRecords(userId, tx)) },
          data,
        });
        // Undo the report link too: all of the change is saved, or none of it.
        if (saved.count !== 1) throw new JobNotSavedError();
      }
      return { refused: false as const };
    });
    if (writeOutcome.refused) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Could not link report — check ownership",
        status: 422,
      });
    }

    const inspection = await prisma.inspection.findFirst({
      where: { id, ...(await ownRecords(userId)) },
      select: {
        id: true,
        reportId: true,
        clientId: true,
        claimNumber: true,
        insurerTemplateId: true,
        insurerProfileId: true,
      },
    });

    return NextResponse.json({ data: inspection });
  } catch (error) {
    if (error instanceof JobNotSavedError) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "This job is not available to change. Nothing was saved",
        status: 404,
      });
    }
    return fromException(request, error, { stage: "inspection-canonical-patch" });
  }
}
