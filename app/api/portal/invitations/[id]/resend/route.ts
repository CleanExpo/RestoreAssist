import { ownRecords } from "@/lib/auth/own-records";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import { CLIENT_LINK_MANAGERS_ONLY } from "@/lib/portal/client-link-permission";
import { extendAndEmailPortalInvitation } from "@/lib/portal/extend-and-email-invitation";
import { apiError, fromException } from "@/lib/api-errors";

// POST /api/portal/invitations/[id]/resend - Resend invitation email
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getServerSession(authOptions);

    if (!session?.user?.id || session.user.userType === "client") {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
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

    const { id: invitationId } = await params;

    // Find invitation
    const invitation = await prisma.portalInvitation.findFirst({
      where: {
        id: invitationId,
        ...(await ownRecords(session.user.id)), // Verify ownership
      },
      include: {
        client: {
          select: {
            name: true,
            email: true,
          },
        },
        user: {
          select: {
            name: true,
            businessName: true,
            organizationId: true,
          },
        },
      },
    });

    if (!invitation) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Invitation not found",
        status: 404,
      });
    }

    // Can't resend if already accepted
    if (invitation.status === "ACCEPTED") {
      return apiError(request, {
        code: "VALIDATION",
        message: "Invitation already accepted",
        status: 400,
      });
    }

    const contractorName =
      invitation.user.businessName || invitation.user.name || "RestoreAssist";

    const result = await extendAndEmailPortalInvitation({
      invitationId: invitation.id,
      token: invitation.token,
      email: invitation.email,
      clientName: invitation.client.name,
      contractorName,
      organizationId: invitation.user.organizationId,
      kind: "reminder",
    });

    if (!result.ok) {
      if (result.reason === "invitation_not_open") {
        // Revoked or accepted between the read above and the write.
        return apiError(request, {
          code: "CONFLICT",
          message:
            "This invitation was revoked or accepted and can no longer be resent",
          status: 409,
        });
      }
      if (result.reason === "email_not_configured") {
        return apiError(request, {
          code: "UPSTREAM_FAILED",
          message: "Email service not configured",
          status: 503,
          stage: "portal/invitations/resend:email-config",
        });
      }
      return apiError(request, {
        code: "UPSTREAM_FAILED",
        message: result.detail ?? "Failed to resend invitation email",
        status: 502,
        stage: "portal/invitations/resend:email-send",
      });
    }

    return NextResponse.json({
      success: true,
      message: "Invitation resent successfully",
    });
  } catch (error) {
    console.error("Error resending invitation:", error);
    return fromException(request, error, {
      stage: "portal/invitations/resend:post",
    });
  }
}
