/**
 * One owner for issuing an authority-form signing link and emailing it.
 *
 * Used by POST /api/authority-forms/:id/send-signature-request (staff send or
 * resend) and by the automatic send when a job is created
 * (lib/authority-forms/auto-send.ts). Both callers check who is asking before
 * they get here; this module only issues the token and sends the email, under
 * the same guards the route always used (RA-8400 closed forms, RA-8589 an
 * unchanged slot).
 */
import { randomUUID } from "crypto";
import { prisma } from "@/lib/prisma";
import {
  formAcceptsSignatureWhere,
  formSignatureRefusal,
  unsignedSlotWhere,
} from "@/lib/authority-forms/signed-record-guard";
import { escapeHtml, getFromEmail } from "@/lib/email";
import { isEmailServiceConfigured } from "@/lib/email/resolve-platform-config";
import { sendTransactionalEmail } from "@/lib/email/send-transactional";
import {
  SIGNING_LINK_TTL_DAYS,
  unchangedSlotWhere,
} from "@/lib/authority-forms/signing-link";
import { readEnv } from "@/lib/env";

export interface SigningRequestForm {
  id: string;
  status: string;
  companyName: string;
  clientName: string;
  clientAddress: string;
  template: { name: string };
}

/** Optional content the business chose to send with the form. */
export interface SigningRequestExtras {
  /** The business's own introduction (Organisation "about us"), written by the owner. */
  introduction?: string | null;
  /** e.g. "A deposit of $275.00 is needed before we book your job." */
  depositLine?: string | null;
  /** Where the client pays that deposit, when a payment link exists. */
  depositPayUrl?: string | null;
  /** Rates the business opted to show, already formatted for display. */
  rates?: ReadonlyArray<{ label: string; amount: string }> | null;
}

export type IssueSigningResult =
  | { ok: true; token: string; subject: string; html: string; to: string }
  | {
      ok: false;
      status: number;
      code: "CONFLICT" | "NOT_FOUND" | "VALIDATION" | "UPSTREAM_FAILED";
      message: string;
      err?: unknown;
    };

function paragraphs(text: string): string {
  return text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br>")}</p>`)
    .join("");
}

export function buildSigningRequestEmail(args: {
  form: SigningRequestForm;
  signatoryName: string;
  signingUrl: string;
  extras?: SigningRequestExtras;
}): { subject: string; html: string } {
  const { form, signatoryName, signingUrl, extras } = args;
  const introHtml = extras?.introduction?.trim()
    ? `<div style="margin: 0 0 16px;"><p style="margin: 0 0 8px;"><strong>About ${escapeHtml(form.companyName)}</strong></p>${paragraphs(extras.introduction)}</div>`
    : "";
  const ratesHtml =
    extras?.rates && extras.rates.length > 0
      ? `<div style="margin: 16px 0;"><p style="margin: 0 0 8px;"><strong>Our rates</strong></p><table style="width: 100%; border-collapse: collapse; font-size: 14px;">${extras.rates
          .map(
            (r) =>
              `<tr><td style="padding: 4px 0; border-bottom: 1px solid #e5e7eb;">${escapeHtml(r.label)}</td><td style="padding: 4px 0; border-bottom: 1px solid #e5e7eb; text-align: right;">${escapeHtml(r.amount)}</td></tr>`,
          )
          .join("")}</table></div>`
      : "";
  const depositHtml = extras?.depositLine
    ? `<p style="background: #fff7ed; border-radius: 8px; padding: 12px 16px;">${escapeHtml(extras.depositLine)}${
        extras.depositPayUrl
          ? ` <a href="${escapeHtml(extras.depositPayUrl)}">Pay the deposit</a>`
          : ""
      }</p>`
    : "";
  return {
    subject: `Signature Required: ${form.template.name} — ${form.clientName}`,
    html: `
        <!DOCTYPE html>
        <html>
        <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; color: #333;">
          <div style="background: #0b1f3a; padding: 30px; border-radius: 12px 12px 0 0; text-align: center;">
            <h1 style="color: white; margin: 0; font-size: 24px;">${escapeHtml(form.companyName)}</h1>
            <p style="color: rgba(255,255,255,0.9); margin: 8px 0 0;">Signature Request</p>
          </div>
          <div style="background: white; padding: 30px; border: 1px solid #e5e7eb; border-top: none; border-radius: 0 0 12px 12px;">
            <p>Hello ${escapeHtml(signatoryName)},</p>
            ${introHtml}
            <p>You have been requested to sign the following authority form:</p>
            <div style="background: #f8fafc; border-radius: 8px; padding: 16px; margin: 16px 0;">
              <p style="margin: 0 0 8px;"><strong>Form:</strong> ${escapeHtml(form.template.name)}</p>
              <p style="margin: 0 0 8px;"><strong>Client:</strong> ${escapeHtml(form.clientName)}</p>
              <p style="margin: 0;"><strong>Address:</strong> ${escapeHtml(form.clientAddress)}</p>
            </div>
            ${ratesHtml}
            ${depositHtml}
            <p>Please click the button below to review and sign the form:</p>
            <div style="text-align: center; margin: 24px 0;">
              <a href="${signingUrl}" style="display: inline-block; padding: 12px 32px; background: #10b981; color: white; text-decoration: none; border-radius: 8px; font-weight: 600;">
                Review & Sign Form
              </a>
            </div>
            <p style="font-size: 13px; color: #6b7280;">This link is unique to you. It stops working once signed, or ${SIGNING_LINK_TTL_DAYS} days after this email was sent. If you did not expect this request, please disregard this email.</p>
          </div>
        </body>
        </html>
      `,
  };
}

/**
 * Issue a fresh signing token for one unsigned slot and email the link.
 * A resend issues a new token, which restarts the link's lifetime.
 */
export async function issueSigningRequest(args: {
  form: SigningRequestForm;
  signatureId: string;
  extras?: SigningRequestExtras;
}): Promise<IssueSigningResult> {
  const { form, signatureId, extras } = args;

  // RA-8400: a cancelled or completed form issues no signing link.
  const closedRefusal = formSignatureRefusal(form as Parameters<typeof formSignatureRefusal>[0]);
  if (closedRefusal) {
    return { ok: false, status: 409, code: "CONFLICT", message: closedRefusal };
  }

  // Scoped by instanceId so a foreign signatureId can never be used.
  const signature = await prisma.authorityFormSignature.findFirst({
    where: { id: signatureId, instanceId: form.id },
  });
  if (!signature) {
    return { ok: false, status: 404, code: "NOT_FOUND", message: "Signature not found" };
  }
  if (!signature.signatoryEmail) {
    return {
      ok: false,
      status: 400,
      code: "VALIDATION",
      message: "Signatory has no email address",
    };
  }
  if (signature.signedAt) {
    return { ok: false, status: 400, code: "VALIDATION", message: "Already signed" };
  }

  const token = randomUUID();
  const updateResult = await prisma.authorityFormSignature.updateMany({
    where: {
      id: signatureId,
      instanceId: form.id,
      ...unsignedSlotWhere(),
      // RA-8589: the slot must still hold the email and token read above.
      ...unchangedSlotWhere(signature),
      instance: formAcceptsSignatureWhere(),
    },
    data: {
      signatureRequestToken: token,
      signatureRequestSent: true,
      signatureRequestSentAt: new Date(),
    },
  });
  if (updateResult.count === 0) {
    const stillThere = await prisma.authorityFormSignature.findFirst({
      where: { id: signatureId, instanceId: form.id },
      select: { id: true },
    });
    return stillThere
      ? {
          ok: false,
          status: 409,
          code: "CONFLICT",
          message:
            "This signatory or form was changed while the request was being sent. Check the details and send again.",
        }
      : { ok: false, status: 404, code: "NOT_FOUND", message: "Signature not found" };
  }

  // Conditional on DRAFT in the write itself (RA-8400).
  if (form.status === "DRAFT") {
    await prisma.authorityFormInstance.updateMany({
      where: { id: form.id, status: "DRAFT" },
      data: { status: "PENDING_SIGNATURES" },
    });
  }

  if (!isEmailServiceConfigured()) {
    return {
      ok: false,
      status: 503,
      code: "UPSTREAM_FAILED",
      message: "Email service is not configured.",
    };
  }

  const baseUrl = readEnv("NEXTAUTH_URL") || "http://localhost:3008";
  const signingUrl = `${baseUrl}/sign/${token}`;
  const { subject, html } = buildSigningRequestEmail({
    form,
    signatoryName: signature.signatoryName,
    signingUrl,
    extras,
  });
  const sendResult = await sendTransactionalEmail({
    from: getFromEmail(),
    to: signature.signatoryEmail,
    subject,
    html,
  });
  if (sendResult.error) {
    return {
      ok: false,
      status: 503,
      code: "UPSTREAM_FAILED",
      message: "Failed to send signature request email.",
      err: sendResult.error,
    };
  }
  return { ok: true, token, subject, html, to: signature.signatoryEmail };
}
