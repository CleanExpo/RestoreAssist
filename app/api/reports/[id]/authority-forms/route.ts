import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ownsRecord } from "@/lib/auth/own-records";
import { withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import { createAuthorityFormForReport } from "@/lib/authority-forms/create-instance";

/**
 * GET /api/reports/:id/authority-forms
 * Get all authority forms for a report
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
    const userId = session.user.id;

    const { id: reportId } = await params;

    // Verify report access
    const report = await prisma.report.findUnique({
      where: { id: reportId },
      select: {
        userId: true,
        createdAt: true,
        assignedManagerId: true,
        assignedAdminId: true,
      },
    });

    if (!report) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Report not found",
        status: 404,
      });
    }

    // Check permissions
    if (
      !(await ownsRecord(userId, report)) &&
      report.assignedManagerId !== userId &&
      report.assignedAdminId !== userId
    ) {
      return apiError(request, {
        code: "FORBIDDEN",
        message: "Forbidden",
        status: 403,
      });
    }

    // Fetch all authority forms for this report
    const forms = await prisma.authorityFormInstance.findMany({
      where: { reportId },
      include: {
        template: {
          select: {
            id: true,
            name: true,
            code: true,
            description: true,
          },
        },
        signatures: {
          orderBy: { createdAt: "asc" },
          select: {
            id: true,
            instanceId: true,
            signatoryName: true,
            signatoryRole: true,
            signatoryEmail: true,
            signatoryPhone: true,
            signatureData: true,
            signatureUrl: true,
            signatureRequestSent: true,
            signatureRequestSentAt: true,
            signatureRequestToken: true,
            ipAddress: true,
            userAgent: true,
            signedAt: true,
            createdAt: true,
            updatedAt: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
      take: 100,
    });

    return NextResponse.json({ forms });
  } catch (error) {
    return fromException(request, error, { stage: "authority-forms-get" });
  }
}

/**
 * POST /api/reports/:id/authority-forms
 * Create a new authority form instance for a report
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
  const { id: reportId } = await params;

  // RA-1266: creates a form instance plus signature placeholders —
  // retry without idempotency duplicates the form and signatures.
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
      const { templateId, authorityDescription, signatoryRoles } = body;

      if (!templateId) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Template ID is required",
          status: 400,
        });
      }

      // Verify report access
      const report = await prisma.report.findUnique({
        where: { id: reportId },
        include: {
          user: {
            select: {
              businessName: true,
              businessLogo: true,
              businessABN: true,
              businessPhone: true,
              businessEmail: true,
              businessAddress: true,
            },
          },
          // RA-8960: the linked client's own email is the signatory address.
          client: { select: { email: true } },
        },
      });

      if (!report) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Report not found",
          status: 404,
        });
      }

      // Check permissions
      if (
        !(await ownsRecord(userId, report)) &&
        report.assignedManagerId !== userId &&
        report.assignedAdminId !== userId
      ) {
        return apiError(request, {
          code: "FORBIDDEN",
          message: "Forbidden",
          status: 403,
        });
      }

      // One owner for creating the form (also used by the automatic send).
      const created = await createAuthorityFormForReport({
        reportId,
        templateId,
        actingUserId: userId,
        authorityDescription,
        signatoryRoles: Array.isArray(signatoryRoles) ? signatoryRoles : null,
        report,
      });
      if (!created.ok) {
        return apiError(request, {
          code: created.reason,
          message: created.reason === "FORBIDDEN" ? "Forbidden" : "Report not found",
          status: created.reason === "FORBIDDEN" ? 403 : 404,
        });
      }
      const formInstance = { id: created.instanceId };

      // Fetch the complete form with signatures
      const completeForm = await prisma.authorityFormInstance.findUnique({
        where: { id: formInstance.id },
        include: {
          template: {
            select: {
              id: true,
              name: true,
              code: true,
              description: true,
              formContent: true,
              isActive: true,
              createdAt: true,
              updatedAt: true,
            },
          },
          signatures: {
            select: {
              id: true,
              instanceId: true,
              signatoryName: true,
              signatoryRole: true,
              signatoryEmail: true,
              signatoryPhone: true,
              signatureData: true,
              signatureUrl: true,
              signatureRequestSent: true,
              signatureRequestSentAt: true,
              signatureRequestToken: true,
              ipAddress: true,
              userAgent: true,
              signedAt: true,
              createdAt: true,
              updatedAt: true,
            },
          },
        },
      });

      return NextResponse.json({ form: completeForm });
    } catch (error) {
      return fromException(request, error, { stage: "authority-forms-post" });
    }
  });
}
