import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ownsRecord } from "@/lib/auth/own-records";
import { withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import {
  formAcceptsSignatureWhere,
  formNewSlotRefusal,
  formSignatureRefusal,
  noSignedSignatureWhere,
  unsignedSlotWhere,
} from "@/lib/authority-forms/signed-record-guard";
import {
  validateSignatureData,
  validateSignatoryName,
} from "@/lib/signatures/signature-format";

/**
 * POST /api/authority-forms/:id/signatures
 * Add a signature to an authority form
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  }
  const userId = session.user.id;
  const { id: formId } = await params;

  // RA-1266: signatures are terminal legal records — prevent duplicate
  // signature rows when the signer double-clicks.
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
      const {
        signatureId,
        signatureData,
        signatoryName,
        signatoryEmail,
        signatoryRole,
        action,
      } = body;

      // Verify form exists and user has access (guards EVERY branch below)
      const form = await prisma.authorityFormInstance.findUnique({
        where: { id: formId },
        include: {
          report: {
            select: {
              userId: true,
              createdAt: true,
              assignedManagerId: true,
              assignedAdminId: true,
            },
          },
          signatures: { select: { signedAt: true }, take: 100 },
        },
      });

      if (!form) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Form not found",
          status: 404,
        });
      }

      // Check permissions
      if (
        !(await ownsRecord(userId, form.report)) &&
        form.report.assignedManagerId !== userId &&
        form.report.assignedAdminId !== userId
      ) {
        return apiError(request, {
          code: "FORBIDDEN",
          message: "Forbidden",
          status: 403,
        });
      }

      // RA-8400: a cancelled or completed form takes no new slot and no
      // new signature.
      const closedRefusal = formSignatureRefusal(form);
      if (closedRefusal) {
        return apiError(request, {
          code: "CONFLICT",
          message: closedRefusal,
          status: 409,
        });
      }

      // Create new signatory slot
      if (action === "add_signatory") {
        if (!signatoryName || !signatoryRole) {
          return apiError(request, {
            code: "VALIDATION",
            message: "Signatory name and role are required",
            status: 400,
          });
        }

        // RA-8400: once anyone has signed, a new slot would appear on the
        // executed document.
        const newSlotRefusal = formNewSlotRefusal(form);
        if (newSlotRefusal) {
          return apiError(request, {
            code: "CONFLICT",
            message: newSlotRefusal,
            status: 409,
          });
        }

        // The same rule sits in the write: the form row is locked by a
        // conditional update, then the slot is created in the same
        // transaction, so a signature or cancellation landing after the read
        // above blocks the create.
        const newSignature = await prisma.$transaction(async (tx) => {
          const open = await tx.authorityFormInstance.updateMany({
            where: {
              id: formId,
              ...formAcceptsSignatureWhere(),
              ...noSignedSignatureWhere(),
            },
            data: { updatedAt: new Date() },
          });
          if (open.count === 0) return null;
          const created = await tx.authorityFormSignature.create({
            data: {
              instanceId: formId,
              signatoryName,
              signatoryRole,
              signatoryEmail: signatoryEmail || null,
            },
          });
          // Update form status to pending if still draft
          await tx.authorityFormInstance.updateMany({
            where: { id: formId, status: "DRAFT" },
            data: { status: "PENDING_SIGNATURES" },
          });
          return created;
        });

        if (!newSignature) {
          return apiError(request, {
            code: "CONFLICT",
            message: "This form changed while you were editing it; reload and try again",
            status: 409,
          });
        }

        return NextResponse.json({ signature: newSignature });
      }

      if (!signatureId || !signatureData) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Signature ID and signature data are required",
          status: 400,
        });
      }

      // RA-8604: same format owner as the public signing route.
      const signatureCheck = await validateSignatureData(signatureData);
      if (!signatureCheck.ok) {
        return apiError(request, {
          code: "VALIDATION",
          message: signatureCheck.error,
          status: 400,
        });
      }
      const nameCheck = validateSignatoryName(signatoryName);
      if (!nameCheck.ok) {
        return apiError(request, {
          code: "VALIDATION",
          message: nameCheck.error,
          status: 400,
        });
      }

      // Get client IP and user agent for verification
      const ipAddress =
        request.headers.get("x-forwarded-for") ||
        request.headers.get("x-real-ip") ||
        "unknown";
      const userAgent = request.headers.get("user-agent") || "unknown";

      // Update signature — scope by instanceId (RA-6961). signatureId is
      // client-supplied; without this guard a caller who owns formId could
      // pass a foreign signatureId and overwrite another tenant's signature.
      const updateResult = await prisma.authorityFormSignature.updateMany({
        // RA-8400: only an unsigned slot on a form that still accepts
        // signatures. A signed slot is a terminal legal record: a second
        // call must not replace its image, name, time or IP.
        where: {
          id: signatureId,
          instanceId: formId,
          ...unsignedSlotWhere(),
          instance: formAcceptsSignatureWhere(),
        },
        data: {
          signatureData,
          signatoryName: nameCheck.name,
          signedAt: new Date(),
          ipAddress,
          userAgent,
        },
      });

      if (updateResult.count === 0) {
        // Scoped by this form, so a 409 never confirms that another
        // tenant's signature id exists.
        const existing = await prisma.authorityFormSignature.findFirst({
          where: { id: signatureId, instanceId: formId },
          select: { id: true },
        });
        if (existing) {
          return apiError(request, {
            code: "CONFLICT",
            message: "This signature has already been recorded",
            status: 409,
          });
        }
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Signature not found",
          status: 404,
        });
      }

      // updateMany does not return the row — re-fetch for the response.
      const signature = await prisma.authorityFormSignature.findUniqueOrThrow(
        { where: { id: signatureId } },
      );

      // Check if all signatures are complete
      const allSignatures = await prisma.authorityFormSignature.findMany({
        where: { instanceId: formId },
        orderBy: { createdAt: "asc" },
        take: 100,
      });

      const allSigned = allSignatures.every((sig) => sig.signedAt !== null);

      // Update form status if all signatures are complete
      if (allSigned) {
        await prisma.authorityFormInstance.update({
          where: { id: formId },
          data: {
            status: "COMPLETED",
            completedAt: new Date(),
          },
        });
      } else {
        // Update to partially signed if at least one signature exists
        const hasAnySignature = allSignatures.some(
          (sig) => sig.signedAt !== null,
        );
        if (hasAnySignature && form.status === "DRAFT") {
          await prisma.authorityFormInstance.update({
            where: { id: formId },
            data: { status: "PARTIALLY_SIGNED" },
          });
        }
      }

      return NextResponse.json({ signature, allSigned });
    } catch (error) {
      console.error("Error adding signature:", error);
      return fromException(request, error, { stage: "add-signature" });
    }
  });
}

/**
 * GET /api/authority-forms/:id/signatures
 * Get all signatures for an authority form
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    const { id: formId } = await params;

    // Verify form exists and user has access
    const form = await prisma.authorityFormInstance.findUnique({
      where: { id: formId },
      include: {
        report: {
          select: {
            userId: true,
            createdAt: true,
            assignedManagerId: true,
            assignedAdminId: true,
          },
        },
      },
    });

    if (!form) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Form not found",
        status: 404,
      });
    }

    // Check permissions
    if (
      !(await ownsRecord(session.user.id, form.report)) &&
      form.report.assignedManagerId !== session.user.id &&
      form.report.assignedAdminId !== session.user.id
    ) {
      return apiError(request, {
        code: "FORBIDDEN",
        message: "Forbidden",
        status: 403,
      });
    }

    const signatures = await prisma.authorityFormSignature.findMany({
      where: { instanceId: formId },
      orderBy: { createdAt: "asc" },
      take: 100,
    });

    return NextResponse.json({ signatures });
  } catch (error) {
    console.error("Error fetching signatures:", error);
    return fromException(request, error, { stage: "list-signatures" });
  }
}
