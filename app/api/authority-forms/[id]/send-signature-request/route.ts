import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ownsRecord } from "@/lib/auth/own-records";
import { withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import { issueSigningRequest } from "@/lib/authority-forms/issue-signing-request";
import { recordCommsEvent } from "@/lib/jobs/comms-chain";

/**
 * POST /api/authority-forms/:id/send-signature-request
 * Send a signature request email to a signatory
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

  // RA-1266: prevent sending duplicate signature-request emails on retry.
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
      const { signatureId } = body;

      if (!signatureId) {
        return apiError(request, {
          code: "VALIDATION",
          message: "signatureId is required",
          status: 400,
        });
      }

      // Verify form and permissions
      const form = await prisma.authorityFormInstance.findUnique({
        where: { id: formId },
        include: {
          template: { select: { name: true } },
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

      // One owner for issuing the link and sending the email; the automatic
      // send on job creation uses the same function.
      const issued = await issueSigningRequest({ form, signatureId });
      if (!issued.ok) {
        return apiError(request, {
          code: issued.code,
          message: issued.message,
          status: issued.status,
          ...(issued.err ? { err: issued.err, stage: "send-signature-request" } : {}),
        });
      }
      const token = issued.token;
      await recordCommsEvent({
        reportId: form.reportId,
        kind: "AUTHORITY_FORM_SENT",
        channel: "EMAIL",
        actorUserId: userId,
        summary: `Authority form "${form.template.name}" sent to the client`,
        content: issued.html,
      });

      return NextResponse.json({ success: true, token });
    } catch (error: any) {
      console.error("[Send Signature Request] Error:", error);
      return fromException(request, error, { stage: "send-signature-request" });
    }
  });
}
