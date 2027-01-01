import { randomBytes } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { resolveClientRecipient } from "@/lib/client-recipient";
import { assertInspectionTenancy } from "@/lib/auth/assert-tenancy";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import { apiError, fromException } from "@/lib/api-errors";
import { isDemoOrReservedRecipient } from "@/lib/email/reserved-recipient";
import { loadBusinessContactForJob } from "@/lib/portal/business-contact";
import { sendEmail } from "@/lib/email-send";
import { getAppUrl } from "@/lib/app-url";
import { CLIENT_LINK_MANAGERS_ONLY } from "@/lib/portal/client-link-permission";
import {
  buildClientPortalInviteEmailHtml,
  clientPortalInviteSubject,
} from "@/lib/portal/client-portal-invite-email";

export const dynamic = "force-dynamic";

function mintToken(): string {
  return randomBytes(32).toString("base64url");
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Sign in required",
        status: 401,
      });
    }
    // D-023: the client portal shows prices, so only a caller who may see money
    // can create or be handed its link. Before any read, so nothing is learned.
    const priceGate = await assertMoneyViewer(session);
    if (!priceGate.ok) {
      return apiError(request, {
        code: priceGate.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
        message: CLIENT_LINK_MANAGERS_ONLY,
        status: priceGate.status,
      });
    }

    const { id } = await params;
    const tenancy = await assertInspectionTenancy(session, id);
    if (!tenancy.ok) {
      return apiError(request, {
        code: tenancy.status === 404 ? "NOT_FOUND" : "FORBIDDEN",
        message: tenancy.reason ?? "Forbidden",
        status: tenancy.status,
      });
    }

    const inspection = await prisma.inspection.findUnique({
      where: { id },
      select: {
        userId: true,
        createdAt: true,
        clientId: true,
        propertyAddress: true,
        inspectionNumber: true,
        client: { select: { id: true, email: true, name: true } },
        report: { select: { clientContactDetails: true, client: { select: { id: true, email: true, name: true } } } },
      },
    });
    if (!inspection) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      });
    }
    const resolved = resolveClientRecipient({
      reportClient: inspection.report?.client,
      inspectionClient: inspection.client,
      reportContactDetails: inspection.report?.clientContactDetails,
    });
    // The resolved address is trimmed; a stored one may have spaces around it.
    const client = resolved ? { ...resolved.client, email: resolved.email } : null;
    if (!client?.id) {
      return apiError(request, {
        code: "VALIDATION",
        message:
          "This claim has no client email on file — add the client's email first.",
        status: 422,
      });
    }
    // The portal opens on the report's client (portalInspectionWhere), so a
    // link sent before the report has one would never show anything.
    if (!inspection.report?.client) {
      return apiError(request, {
        code: "VALIDATION",
        message: "The portal shows this client's report. Create it with the client's email; if the job already has a report, RestoreAssist support can link the client to it.",
        status: 422,
      });
    }
    if (isDemoOrReservedRecipient(client.email)) {
      return apiError(request, {
        code: "VALIDATION",
        message:
          "This client email is a sample or reserved address and cannot receive a portal link.",
        status: 422,
      });
    }

    const validForDays = 30;
    const expiresAt = new Date(Date.now() + validForDays * 24 * 60 * 60 * 1000);
    const existing = await prisma.clientPortalAccount.findFirst({
      where: { clientId: client.id, inspectionId: id, revokedAt: null },
      select: { id: true, token: true },
    });
    let token: string;
    if (existing) {
      await prisma.clientPortalAccount.update({
        where: { id: existing.id },
        data: { expiresAt },
      });
      token = existing.token;
    } else {
      token = (
        await prisma.clientPortalAccount.create({
          data: {
            clientId: client.id,
            inspectionId: id,
            token: mintToken(),
            expiresAt,
          },
          select: { token: true },
        })
      ).token;
    }

    const url = `${getAppUrl()}/portal/${token}`;

    const business = await loadBusinessContactForJob(inspection.userId, inspection.createdAt);
    const contractorName = business?.name || "Your restoration team";

    const messageId = await sendEmail({
      to: client.email,
      subject: clientPortalInviteSubject(contractorName),
      html: buildClientPortalInviteEmailHtml({
        url,
        contractorName,
        businessPhone: business?.phone,
        validForDays,
        clientName: client.name,
        inspectionNumber: inspection.inspectionNumber,
        propertyAddress: inspection.propertyAddress,
      }),
    });

    if (messageId) {
      await prisma.auditLog.create({
        data: {
          inspectionId: id,
          userId: session.user.id,
          action: "CLIENT_PORTAL_LINK_EMAILED",
          entityType: "Client",
          entityId: client.id,
          changes: JSON.stringify({
            channel: "email",
            providerMessageId: messageId,
          }),
        },
      });
    }

    return NextResponse.json({
      data: {
        url,
        emailed: Boolean(messageId),
        messageId,
        expiresAt: expiresAt.toISOString(),
      },
    });
  } catch (e) {
    return fromException(request, e);
  }
}
