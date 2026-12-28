import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ownRecords } from "@/lib/auth/own-records";
import { generateInvoiceSentEmail } from "@/lib/invoices/email-templates";
import { isDraft } from "@/lib/invoice-status";
import { withIdempotency } from "@/lib/idempotency";
import { mintPublicToken } from "@/lib/invoices/public-token";
import { apiError, fromException } from "@/lib/api-errors";
import { isEmailServiceConfigured } from "@/lib/email/resolve-platform-config";
import { sendTransactionalEmail } from "@/lib/email/send-transactional";
import { getFromEmail, withEmailTimeout } from "@/lib/email";
import {
  InvoiceSendRefused,
  reserveInvoiceSend,
} from "@/lib/invoices/lock-invoice-for-mutation";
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
        (!(invoice as any).publicTokenExpiresAt ||
          new Date((invoice as any).publicTokenExpiresAt).getTime() > now);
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

      // RA-9326: from here until the provider answers, the invoice can't be
      // edited, deleted or sent a second time.
      try {
        await prisma.$transaction((tx) =>
          reserveInvoiceSend(tx, {
            id,
            userId,
            updatedAt: invoice.updatedAt,
            recipient: invoice.customerEmail,
          }),
        );
      } catch (error) {
        if (!(error instanceof InvoiceSendRefused)) throw error;
        return apiError(request, {
          code: "CONFLICT",
          message: error.message,
          status: 409,
        });
      }
      const sendFailed = () =>
        prisma.invoiceAuditLog
          .create({
            data: {
              invoiceId: id,
              userId,
              action: "send_failed",
              description: `Invoice was not sent to ${invoice.customerEmail}`,
            },
          })
          .catch((error: unknown) =>
            console.error("Could not record the failed send:", error),
          );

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
          await sendFailed();
          const message = emailError.message || "Email provider rejected the send";
          console.error("Email send error:", emailError);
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

        // Update invoice in transaction
        await prisma.$transaction([
          prisma.invoice.update({
            where: { id, ...(await ownRecords(userId)) },
            data: {
              status: "SENT",
              sentDate: new Date(),
              publicToken,
              ...(newExpiresAt
                ? {
                    publicTokenExpiresAt: newExpiresAt,
                    publicTokenRotatedAt: newRotatedAt,
                  }
                : {}),
            } as any,
          }),
          prisma.invoiceEmail.create({
            data: {
              invoiceId: id,
              emailType: "SENT",
              recipientEmail: invoice.customerEmail,
              subject: `Invoice ${invoice.invoiceNumber}`,
              resendEmailId: emailData?.id,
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

        return NextResponse.json({
          success: true,
          message: "Invoice sent successfully",
          emailId: emailData?.id,
        });
      } catch (emailError: unknown) {
        // RA-786: do not leak raw provider messages to clients
        console.error("Email send error:", emailError);
        const raw =
          emailError instanceof Error ? emailError.message : String(emailError);
        // A timeout doesn't say whether it went, so the hold runs its time.
        if (/timed out/i.test(raw)) {
          return apiError(request, {
            code: "UPSTREAM_FAILED",
            message:
              "We couldn't confirm the email was sent. Check with the customer, or wait two minutes and send it again.",
            status: 503,
            err: emailError,
            stage: "send-email",
          });
        }
        await sendFailed();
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
    } catch (error: unknown) {
      console.error("Error sending invoice:", error);
      return fromException(request, error, { stage: "send" });
    }
  });
}
