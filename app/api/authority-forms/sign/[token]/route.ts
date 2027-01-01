import { markAutoFormViewed, onClientSigned } from "@/lib/authority-forms/auto-send";
import { ratesFromSummary } from "@/lib/authority-forms/rates-summary";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { applyRateLimit, getClientIp } from "@/lib/rate-limiter";
import { apiError } from "@/lib/api-errors";
import { verifyBotId } from "@/lib/auth/botid";
import { validateCsrf } from "@/lib/csrf";
import { notifySignatoryOfSignedCopy } from "@/lib/authority-forms/notify-signatory-copy";
import { reportError } from "@/lib/observability";
import {
  isSigningLinkLive,
  liveSigningLinkWhere,
} from "@/lib/authority-forms/signing-link";
import {
  formAcceptsSignatureWhere,
  formSignatureRefusal,
  unsignedSlotWhere,
} from "@/lib/authority-forms/signed-record-guard";
import {
  validateSignatureData,
  validateSignatoryName,
} from "@/lib/signatures/signature-format";

const SIGNATURE_TOKEN_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_FORM_SIGNATURES_RETURNED = 25;

function isValidSignatureToken(token: string): boolean {
  return SIGNATURE_TOKEN_PATTERN.test(token);
}

/**
 * GET /api/authority-forms/sign/:token
 * Public endpoint — looks up signing token, returns form data + signatory info
 * No auth required (token-based access)
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> },
) {
  try {
    // Rate limit: 20 requests per 15 minutes per IP
    const rateLimited = await applyRateLimit(request, {
      maxRequests: 20,
      prefix: "form-sign",
    });
    if (rateLimited) return rateLimited;

    const { token } = await params;

    if (!token || !isValidSignatureToken(token)) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Invalid or expired signing link",
        status: 404,
      });
    }

    const signature = await prisma.authorityFormSignature.findUnique({
      where: { signatureRequestToken: token },
      include: {
        instance: {
          include: {
            template: { select: { name: true, code: true } },
            signatures: {
              select: {
                id: true,
                signatoryName: true,
                signatoryRole: true,
                signedAt: true,
              },
              orderBy: { createdAt: "asc" },
              take: MAX_FORM_SIGNATURES_RETURNED,
            },
          },
        },
      },
    });

    if (!signature) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Invalid or expired signing link",
        status: 404,
      });
    }

    if (signature.signedAt) {
      return NextResponse.json(
        {
          error: "already_signed",
          message: "This form has already been signed",
        },
        { status: 400 },
      );
    }

    // RA-8589: an unsigned link lapses SIGNING_LINK_TTL_DAYS after it was
    // sent. Same reply as an unknown token, so an old link reveals nothing.
    if (!isSigningLinkLive(signature.signatureRequestSentAt)) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Invalid or expired signing link",
        status: 404,
      });
    }

    const form = signature.instance;

    // Chain of custody: record the client opening the link (first time only).
    // Never blocks the page.
    try {
      await markAutoFormViewed(signature.id);
    } catch (err) {
      console.error("[Sign Token GET] view record failed:", err);
    }

    return NextResponse.json({
      signatory: {
        id: signature.id,
        name: signature.signatoryName,
        role: signature.signatoryRole,
        email: signature.signatoryEmail,
      },
      form: {
        id: form.id,
        templateName: form.template.name,
        templateCode: form.template.code,
        companyName: form.companyName,
        companyLogo: form.companyLogo,
        companyPhone: form.companyPhone,
        companyEmail: form.companyEmail,
        clientName: form.clientName,
        clientAddress: form.clientAddress,
        incidentBrief: form.incidentBrief,
        incidentDate: form.incidentDate,
        authorityDescription: form.authorityDescription,
        // Opt-in rates the business chose to show (null when not shown).
        rates: ratesFromSummary(form.ratesSummary),
        status: form.status,
        signatures: form.signatures,
      },
    });
  } catch (error: any) {
    console.error("[Sign Token GET] Error:", error);
    return apiError(request, {
      code: "INTERNAL",
      message: "Failed to load signing page",
      status: 500,
      err: error,
      stage: "sign-get",
    });
  }
}

/**
 * POST /api/authority-forms/sign/:token
 * Public endpoint — submit a signature via token
 * Saves signature data, IP, user agent, marks signedAt
 * Auto-updates form status if all signatures complete
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> },
) {
  try {
    // Rate limit: 10 submissions per 15 minutes per IP
    const rateLimited = await applyRateLimit(request, {
      maxRequests: 10,
      prefix: "form-sign-submit",
    });
    if (rateLimited) return rateLimited;

    // Public token-gated legal write: parity with other portal write routes —
    // bot defence + same-origin CSRF before any DB work (#46).
    const bot = await verifyBotId();
    if (!bot.ok) {
      return apiError(request, {
        code: "FORBIDDEN",
        message: "Request blocked",
        status: 403,
      });
    }
    const csrf = validateCsrf(request);
    if (csrf) return csrf;

    const { token } = await params;
    const body = await request.json();
    const { signatureData, signatoryName } = body ?? {};

    if (!token || !isValidSignatureToken(token)) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Invalid or expired signing link",
        status: 404,
      });
    }

    // RA-8604: one owner decides what a stored signature may look like, so a
    // value the PDF maker cannot draw is refused here rather than stored.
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

    // Look up the signature record to get the id and instanceId
    const signature = await prisma.authorityFormSignature.findUnique({
      where: { signatureRequestToken: token },
      select: {
        id: true,
        instanceId: true,
        signatoryName: true,
        signatoryEmail: true,
        signatureRequestSentAt: true,
        signatoryRole: true,
        instance: { select: { status: true, reportId: true } },
      },
    });

    // RA-8589: an expired link gets the same reply as an unknown token.
    if (!signature || !isSigningLinkLive(signature.signatureRequestSentAt)) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Invalid or expired signing link",
        status: 404,
      });
    }

    // RA-8400: a cancelled or completed form cannot be signed. The same rule
    // is repeated in the write below, which is what actually holds it.
    const closedRefusal = signature.instance
      ? formSignatureRefusal(signature.instance)
      : null;
    if (closedRefusal) {
      return apiError(request, {
        code: "CONFLICT",
        message: closedRefusal,
        status: 409,
      });
    }

    // Capture verification data
    const ipAddress = getClientIp(request);
    const userAgent = request.headers.get("user-agent") || "unknown";

    // Atomic check-and-sign: updateMany with WHERE signedAt IS NULL prevents the
    // double-tap race where two simultaneous submissions both read signedAt=null,
    // both pass the guard, and both record the signature (firing completion emails twice).
    // The token is re-checked here too (RA-7634): if staff revoke or rotate the
    // client's portal link between the lookup above and this write, the cleared
    // token must not still sign.
    const result = await prisma.authorityFormSignature.updateMany({
      where: {
        id: signature.id,
        signatureRequestToken: token,
        // RA-8589: the link must still be live at the moment of the write.
        ...liveSigningLinkWhere(),
        ...unsignedSlotWhere(),
        // RA-8400: the form status is read inside the same write.
        instance: formAcceptsSignatureWhere(),
      },
      data: {
        signatureData: signatureData as string,
        signatoryName: nameCheck.name ?? signature.signatoryName,
        signedAt: new Date(),
        ipAddress,
        userAgent,
      },
    });

    if (result.count === 0) {
      return apiError(request, {
        code: "CONFLICT",
        message: "This form has already been signed",
        status: 400,
      });
    }

    // Fetch the updated record for instanceId-based checks below
    const updated = await prisma.authorityFormSignature.findUnique({
      where: { id: signature.id },
    });
    if (!updated) {
      return apiError(request, {
        code: "INTERNAL",
        message: "Internal server error",
        status: 500,
      });
    }

    // Check if all signatures for this form are now complete
    const unsignedSignatureCount = await prisma.authorityFormSignature.count({
      where: { instanceId: signature.instanceId, signedAt: null },
    });

    const allSigned = unsignedSignatureCount === 0;

    if (allSigned) {
      await prisma.authorityFormInstance.update({
        where: { id: signature.instanceId },
        data: {
          status: "COMPLETED",
          completedAt: new Date(),
        },
      });
    } else {
      // Update to PARTIALLY_SIGNED if not already
      const form = await prisma.authorityFormInstance.findUnique({
        where: { id: signature.instanceId },
        select: { status: true },
      });

      if (
        form &&
        form.status !== "PARTIALLY_SIGNED" &&
        form.status !== "COMPLETED"
      ) {
        await prisma.authorityFormInstance.update({
          where: { id: signature.instanceId },
          data: { status: "PARTIALLY_SIGNED" },
        });
      }
    }

    // Chain of custody and the booking gate: a client signature may make the
    // job ready to book. Never undoes or fails the recorded signature.
    if (signature.signatoryRole === "CLIENT") {
      try {
        await onClientSigned(signature.instance.reportId, signature.id);
      } catch (err) {
        console.error("[Sign Token POST] signed follow-up failed:", err);
      }
    }

    // Copy to the signatory only on this unsigned → signed transition.
    // Email failure must not undo or fail the already-recorded signature.
    try {
      await notifySignatoryOfSignedCopy({
        instanceId: signature.instanceId,
        signatoryEmail: signature.signatoryEmail,
        signatoryName: nameCheck.name ?? signature.signatoryName,
      });
    } catch (emailError) {
      console.error(
        "[Sign Token POST] Signatory copy email failed:",
        emailError,
      );
      reportError(emailError, { stage: "authority-form-signatory-copy" });
    }

    return NextResponse.json({
      success: true,
      allSigned,
      formId: signature.instanceId,
    });
  } catch (error: any) {
    console.error("[Sign Token POST] Error:", error);
    return apiError(request, {
      code: "INTERNAL",
      message: "Failed to submit signature",
      status: 500,
      err: error,
      stage: "sign-post",
    });
  }
}
