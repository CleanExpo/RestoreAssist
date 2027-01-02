import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ownRecords } from "@/lib/auth/own-records";
import { applyRateLimit } from "@/lib/rate-limiter";
import { apiError, fromException } from "@/lib/api-errors";
import {
  reportHoldsNoSignedFormWhere,
  reportsHoldingSignedForms,
  SignedFormCascadeError,
} from "@/lib/authority-forms/signed-record-guard";

export async function DELETE(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);

    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    // Rate limit: 10 bulk deletes per 15 minutes per user
    const rateLimited = await applyRateLimit(request, {
      maxRequests: 10,
      prefix: "reports-bulk-delete",
      key: session.user.id,
    });
    if (rateLimited) return rateLimited;

    const body = await request.json();
    const { ids } = body;

    if (!ids || !Array.isArray(ids) || ids.length === 0) {
      return apiError(request, {
        code: "VALIDATION",
        message: "No report IDs provided",
        status: 400,
      });
    }

    if (ids.length > 100) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Maximum 100 reports can be deleted at once",
        status: 400,
      });
    }

    // Verify all reports belong to the user
    const reports = await prisma.report.findMany({
      where: {
        id: { in: ids },
        ...(await ownRecords(session.user.id)),
      },
      select: { id: true },
      take: ids.length,
    });

    if (reports.length !== ids.length) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Some reports not found or not authorized",
        status: 404,
      });
    }

    // RA-8526: deleting a report cascades into its authority forms and their
    // signatures. Refuse the whole batch when any report holds a signed form,
    // and carry the same rule in the delete so a late signature still blocks.
    const held = await reportsHoldingSignedForms(prisma, {
      id: { in: ids },
      ...(await ownRecords(session.user.id)),
    });
    if (held.length > 0) {
      return apiError(request, {
        code: "CONFLICT",
        message: `${held.length} of the selected reports hold a signed authority form and cannot be deleted. A signed authority form is the client's legal consent. Nothing was deleted`,
        status: 409,
        context: { blockedReportIds: held },
      });
    }

    const deleted = await prisma.$transaction(async (tx) => {
      const result = await tx.report.deleteMany({
        where: {
          id: { in: ids },
          ...(await ownRecords(session.user.id, tx)),
          ...reportHoldsNoSignedFormWhere(),
        },
      });
      // All or nothing: a signature that landed after the check above leaves
      // a report behind, so roll the batch back rather than delete part of it.
      if (result.count !== ids.length) {
        throw new SignedFormCascadeError([]);
      }
      return result;
    }).catch((err: unknown) => {
      if (err instanceof SignedFormCascadeError) return null;
      throw err;
    });
    if (!deleted) {
      // A report can also have been deleted, or stopped being the caller's.
      // Name a signature only when there is one.
      const signedSince = await reportsHoldingSignedForms(prisma, {
        id: { in: ids },
        ...(await ownRecords(session.user.id)),
      });
      return apiError(request, {
        code: "CONFLICT",
        message:
          signedSince.length > 0
            ? "One of the selected reports now holds a signed authority form, so nothing was deleted"
            : "The selected reports changed while they were being deleted, so nothing was deleted. Refresh the list and try again",
        status: 409,
      });
    }

    return NextResponse.json({
      message: `${ids.length} reports deleted successfully`,
      deletedCount: ids.length,
    });
  } catch (error) {
    return fromException(request, error, { stage: "bulk-delete" });
  }
}
