import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ownRecords } from "@/lib/auth/own-records";
import { generateInvoiceSentEmail } from "@/lib/invoices/email-templates";
import { isDraft } from "@/lib/invoice-status";
import { withIdempotency } from "@/lib/idempotency";
import { closeStaleCheckouts } from "@/lib/invoices/checkout-session";
import { mintPublicToken } from "@/lib/invoices/public-token";
import { apiError, fromException } from "@/lib/api-errors";
import { isEmailServiceConfigured } from "@/lib/email/resolve-platform-config";
import { sendTransactionalEmail } from "@/lib/email/send-transactional";
import { getFromEmail, withEmailTimeout } from "@/lib/email";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import {
  INVOICE_SELLER_USER_SELECT,
  invoiceSeller,
} from "@/lib/invoices/invoice-seller";

function isEmailConfigError(message: string): boolean {
  const m = message.toLowerCase();
  return (
    m.includes("api key") ||
    m.includes("unauthorized") ||
    m.includes("not configured") ||
    m.includes("from address") ||
    m.includes("domain is not verified")
  );
}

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
  // RA-8494: prices only for a caller who may see money (never a technician).
  const priceGate = await assertMoneyViewer(session);
  if (!priceGate.ok) {
    return apiError(request, {
      code: priceGate.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
      message: priceGate.reason,
      status: priceGate.status,
    });
  }
  const userId = session.user.id;

  // RA-1266: Idempotency-Key prevents sending the same invoice email twice
  // when a client retries — customer annoyance + delivery-reputation hit.
  return withIdempotency(request, userId, async () => {
    try {
      const { id } = await params;

      const invoice = await prisma.invoice.findUnique({
        where: {
          id,
          ...(await ownRecords(userId)),
        },
        include: {
          // lineItems aren't read below — the email template uses parent
          // scalars only — selecting id keeps the relation contract explicit.
          lineItems: {
            orderBy: { sortOrder: "asc" },
            select: { id: true },
          },
          user: {
            select: { ...INVOICE_SELLER_USER_SELECT, organizationId: true },
          },
        },
      });

      if (!invoice) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Invoice not found",
          status: 404,
        });
      }

      // Allow send from DRAFT (first send) or SENT (resend)
      if (!isDraft(invoice.status) && invoice.status !== "SENT") {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invoice cannot be sent in current status",
          status: 400,
        });
      }

      if (!isEmailServiceConfigured()) {
        return apiError(request, {
          code: "UPSTREAM_FAILED",
          message:
            "Email service not configured. Set MAILTRAP_API_KEY and SENDER_EMAIL.",
          status: 503,
        });
      }

      // RA-1596 — mint a high-entropy token + 90-day expiry on first
      // send. Previously `inv_${invoice.id}_${Date.now()}` which was
      // predictable and had no expiry. We re-use the existing token
      // only if it's still present AND hasn't expired; otherwise we
      // rotate so a leaked old link can't be resurrected.
      const now = Date.now();
      const existingValid =
        invoice.publicToken &&
        (!invoice.publicTokenExpiresAt ||
          new Date(invoice.publicTokenExpiresAt).getTime() > now);
      let publicToken = invoice.publicToken ?? "";
      let newExpiresAt: Date | undefined;
      let newRotatedAt: Date | undefined;
      if (!existingValid) {
        const minted = mintPublicToken();
        publicToken = minted.token;
        newExpiresAt = minted.expiresAt;
        newRotatedAt = minted.rotatedAt;
      }

      // The business sends the invoice, whoever on staff raised it.
      const seller = invoiceSeller(invoice.user);
      const displayName = seller.businessName;
      const replyTo = seller.businessEmail || undefined;

      // Always send from the verified Mailtrap sender. Using the
      // technician's personal/business mailbox as `from` fails delivery
      // unless that domain is verified on the Mailtrap account.
      const fromAddress = getFromEmail();

      const emailHtml = generateInvoiceSentEmail({
        invoiceNumber: invoice.invoiceNumber,
        invoiceDate: invoice.invoiceDate,
        dueDate: invoice.dueDate,
        totalIncGST: invoice.totalIncGST,
        amountDue: invoice.amountDue,
        customerName: invoice.customerName,
        publicToken,
        businessName: displayName,
        businessEmail: seller.businessEmail || undefined,
        businessPhone: seller.businessPhone || undefined,
        appUrl: process.env.NEXT_PUBLIC_APP_URL || "https://restoreassist.app",
      });

      // Mark it sent before the email goes, and only if it is still the version
      // read above. From here an edit is refused, so the figures in the email
      // are the figures on the invoice. A failed send puts the draft back.
      const reservedAt = new Date();
      const reserved = await prisma.invoice.updateMany({
        where: {
          id,
          ...(await ownRecords(userId)),
          status: invoice.status,
          updatedAt: invoice.updatedAt,
        },
        data: {
          status: "SENT",
          sentDate: reservedAt,
          publicToken,
          ...(newExpiresAt
            ? {
                publicTokenExpiresAt: newExpiresAt,
                publicTokenRotatedAt: newRotatedAt,
              }
            : {}),
        },
      });
      if (reserved.count === 0) {
        const response = apiError(request, {
          code: "CONFLICT",
          message:
            "This invoice changed while it was being sent, so it was not sent. Check it, then send it again.",
          status: 409,
        });
        // The same key may send it once the invoice has been checked.
        response.headers.set("X-RestoreAssist-Idempotency-No-Cache", "true");
        return response;
      }
      // The link stays: a send that timed out may still have been delivered.
      const putBack = async () => {
        await prisma.invoice.updateMany({
          where: {
            id,
            ...(await ownRecords(userId)),
            status: "SENT",
            sentDate: reservedAt,
            amountPaid: invoice.amountPaid,
          },
          data: {
            status: invoice.status,
            sentDate: invoice.sentDate,
          },
        });
        // The invoice was open to pay for a moment, and a draft is not.
        await closeStaleCheckouts(id);
      };

      let emailId: string | undefined;
      try {
        const sent = await withEmailTimeout(
          sendTransactionalEmail({
            from: fromAddress,
            to: invoice.customerEmail,
            subject: `Invoice ${invoice.invoiceNumber} from ${displayName}`,
            html: emailHtml,
            ...(replyTo ? { replyTo } : {}),
          }),
        );
        const emailData = sent.data;
        const emailError = sent.error;

        if (emailError) {
          const message = emailError.message || "Email provider rejected the send";
          console.error("Email send error:", emailError);
          await putBack();
          return apiError(request, {
            code: "UPSTREAM_FAILED",
            message: isEmailConfigError(message)
              ? "Email service misconfigured — check MAILTRAP_API_KEY and SENDER_EMAIL (verified domain)."
              : "Failed to send invoice email. Please try again shortly.",
            status: 503,
            err: emailError,
            stage: "send-email",
          });
        }
        emailId = emailData?.id;
      } catch (emailError: unknown) {
        // RA-786: do not leak raw provider messages to clients
        console.error("Email send error:", emailError);
        await putBack();
        const raw =
          emailError instanceof Error ? emailError.message : String(emailError);
        return apiError(request, {
          code: "UPSTREAM_FAILED",
          message: isEmailConfigError(raw)
            ? "Email service misconfigured — check MAILTRAP_API_KEY and SENDER_EMAIL (verified domain)."
            : "Failed to send invoice email. Please try again shortly.",
          status: 503,
          err: emailError,
          stage: "send-email",
        });
      }

      // The email has gone. A history entry that cannot be written must not
      // read as a failed send, or the customer is sent it twice.
      try {
        await prisma.$transaction([
          prisma.invoiceEmail.create({
            data: {
              invoiceId: id,
              emailType: "SENT",
              recipientEmail: invoice.customerEmail,
              subject: `Invoice ${invoice.invoiceNumber}`,
              resendEmailId: emailId,
            },
          }),
          prisma.invoiceAuditLog.create({
            data: {
              invoiceId: id,
              userId,
              action: "sent",
              description: `Invoice sent to ${invoice.customerEmail}`,
            },
          }),
        ]);
      } catch (historyError) {
        console.error("Invoice sent, but its history was not saved:", historyError);
      }

      return NextResponse.json({
        success: true,
        message: "Invoice sent successfully",
        emailId,
      });
    } catch (error: unknown) {
      console.error("Error sending invoice:", error);
      return fromException(request, error, { stage: "send" });
    }
  });
}
