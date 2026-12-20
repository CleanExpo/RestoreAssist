import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { generateInvoiceSentEmail } from "@/lib/invoices/email-templates";
import { isDraft } from "@/lib/invoice-status";
import { withIdempotency } from "@/lib/idempotency";
import { mintPublicToken } from "@/lib/invoices/public-token";
import { apiError, fromException } from "@/lib/api-errors";
import { isEmailServiceConfigured } from "@/lib/email/resolve-platform-config";
import { sendTransactionalEmail } from "@/lib/email/send-transactional";
import { getFromEmail, withEmailTimeout } from "@/lib/email";
import { assertMoneyViewer } from "@/lib/auth/redact-money";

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
          userId,
        },
        include: {
          // lineItems aren't read below — the email template uses parent
          // scalars only — selecting id keeps the relation contract explicit.
          lineItems: {
            orderBy: { sortOrder: "asc" },
            select: { id: true },
          },
          user: {
            select: {
              name: true,
              email: true,
              businessName: true,
              businessEmail: true,
              businessPhone: true,
              organizationId: true,
            },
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
        // D-05 (audit 2026-12-21): save the new token BEFORE the email goes
        // out. It used to be written only in the post-send transaction, so a
        // failed write left the client holding a link to "Invoice not found",
        // and a retry minted a different token. Saved first, a retry reuses
        // this same token (existingValid above). If this write fails, nothing
        // is sent. Status stays as it is until the send succeeds.
        await prisma.invoice.update({
          where: { id, userId },
          data: {
            publicToken,
            publicTokenExpiresAt: newExpiresAt,
            publicTokenRotatedAt: newRotatedAt,
          } as any,
        });
      }

      const displayName =
        invoice.user.businessName || invoice.user.name || "RestoreAssist";
      const replyTo =
        invoice.user.businessEmail || invoice.user.email || undefined;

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
        businessEmail: invoice.user.businessEmail || undefined,
        businessPhone: invoice.user.businessPhone || undefined,
        appUrl: process.env.NEXT_PUBLIC_APP_URL || "https://restoreassist.app",
      });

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
          const message =
            emailError.message || "Email provider rejected the send";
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

        // Record the send. The token is already saved (above), so the link
        // in the email resolves even if this bookkeeping write fails.
        try {
          await prisma.$transaction([
            prisma.invoice.update({
              where: { id, userId },
              data: {
                status: "SENT",
                sentDate: new Date(),
                publicToken,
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
        } catch (recordError: unknown) {
          // The email HAS gone. Say so, rather than "failed to send", which
          // invited a duplicate resend; the link it carries works.
          return apiError(request, {
            code: "INTERNAL",
            message:
              "The invoice was emailed, but its sent status could not be saved. Refresh before sending again.",
            status: 500,
            err: recordError,
            stage: "record-send",
          });
        }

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
