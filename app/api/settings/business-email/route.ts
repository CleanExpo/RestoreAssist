import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { apiError, fromException } from "@/lib/api-errors";
import {
  disconnectMailbox,
  getBusinessSenderView,
  saveBusinessSenderDetails,
} from "@/lib/email/business-sender";
import {
  googleClientCredentials,
  microsoftClientCredentials,
} from "@/lib/email/business-mailbox";
import { listRecentDeliveryFailures } from "@/lib/email/delivery-failures";
import { ownedOrganizationId } from "@/lib/email/business-email-owner";

/**
 * /api/settings/business-email — "Your business email" (founder 17/12/2026).
 *
 * GET    the sender settings (never a token), which mailbox sign-ins are
 *        available, and the business's recent failed customer emails.
 * PUT    save display name, business email and reply-to.
 * DELETE disconnect the mailbox; email goes back to the platform sender.
 *
 * Owner only. The organisation comes from the signed-in user, never the body.
 */
const EMAIL_SHAPE = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;
const MAX_EMAIL = 254;
const MAX_NAME = 120;

async function resolveOwner(request: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return {
      error: apiError(request, { code: "UNAUTHORIZED", message: "Unauthorized", status: 401 }),
    } as const;
  }
  const organizationId = await ownedOrganizationId(session.user.id);
  if (!organizationId) {
    return {
      error: apiError(request, {
        code: "FORBIDDEN",
        message: "Only the business owner can change the business email.",
        status: 403,
      }),
    } as const;
  }
  return { organizationId } as const;
}

function optionalEmail(value: unknown): { ok: true; value: string | null } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== "string") return { ok: false };
  const trimmed = value.trim();
  if (trimmed === "") return { ok: true, value: null };
  if (trimmed.length > MAX_EMAIL || !EMAIL_SHAPE.test(trimmed)) return { ok: false };
  return { ok: true, value: trimmed.toLowerCase() };
}

export async function GET(request: NextRequest) {
  try {
    const owner = await resolveOwner(request);
    if ("error" in owner) return owner.error;
    const [sender, failures] = await Promise.all([
      getBusinessSenderView(owner.organizationId),
      listRecentDeliveryFailures(owner.organizationId),
    ]);
    return NextResponse.json({
      data: {
        sender,
        available: {
          google: googleClientCredentials() !== null,
          microsoft: microsoftClientCredentials() !== null,
        },
        failures,
      },
    });
  } catch (err) {
    return fromException(request, err, { stage: "business-email:get" });
  }
}

export async function PUT(request: NextRequest) {
  try {
    const owner = await resolveOwner(request);
    if ("error" in owner) return owner.error;
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") {
      return apiError(request, { code: "VALIDATION", message: "Invalid request", status: 400 });
    }
    const businessEmail = optionalEmail(body.businessEmail);
    const replyTo = optionalEmail(body.replyTo);
    if (!businessEmail.ok || !replyTo.ok) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Enter a valid email address.",
        status: 400,
      });
    }
    let displayName: string | null = null;
    if (typeof body.displayName === "string") {
      const cleaned = body.displayName.replace(/[\r\n"<>\\]/g, "").trim();
      if (cleaned.length > MAX_NAME) {
        return apiError(request, {
          code: "VALIDATION",
          message: `Keep the display name under ${MAX_NAME} characters.`,
          status: 400,
        });
      }
      displayName = cleaned || null;
    }
    const sender = await saveBusinessSenderDetails(owner.organizationId, {
      displayName,
      businessEmail: businessEmail.value,
      replyTo: replyTo.value,
    });
    return NextResponse.json({ data: { sender } });
  } catch (err) {
    return fromException(request, err, { stage: "business-email:put" });
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const owner = await resolveOwner(request);
    if ("error" in owner) return owner.error;
    await disconnectMailbox(owner.organizationId);
    const sender = await getBusinessSenderView(owner.organizationId);
    return NextResponse.json({ data: { sender } });
  } catch (err) {
    return fromException(request, err, { stage: "business-email:delete" });
  }
}
