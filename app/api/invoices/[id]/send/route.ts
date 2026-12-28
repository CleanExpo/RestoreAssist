import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { ownRecords } from "@/lib/auth/own-records";
import { generateInvoiceSentEmail } from "@/lib/invoices/email-templates";
import { isDraft } from "@/lib/invoice-status";
import { withIdempotency } from "@/lib/idempotency";
import { mintPublicToken } from "@/lib/invoices/public-token";
import { apiError, fromException } from "@/lib/api-errors";
import { isEmailServiceConfigured } from "@/lib/email/resolve-platform-config";
import { sendTransactionalEmail } from "@/lib/email/send-transactional";
import {
  EMAIL_SEND_TIMEOUT_MS,
  getFromEmail,
  withEmailTimeout,
} from "@/lib/email";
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

/** Time for the database around the email: half before it goes, half after. */
const SAVE_ALLOWANCE_MS = 10_000;

/** Undoes the send: the invoice is not the version that was read. */
class ChangedWhileSendingError extends Error {}

/** Undoes the send: the provider refused the email or never answered. */
class EmailNotSentError extends Error {
  constructor(readonly reason: unknown) {
    super(
      typeof (reason as { message?: unknown } | null)?.message === "string"
        ? (reason as { message: string }).message
        : String(reason),
    );
  }
}

/** The version on the sender's screen, or null when the page did not say. */
function shownVersion(rawBody: string): Date | null {
  try {
    const value: unknown = JSON.parse(rawBody || "{}")?.expectedUpdatedAt;
    const at = typeof value === "string" ? new Date(value) : null;
    return at && !Number.isNaN(at.getTime()) ? at : null;
  } catch {
    return null;
  }
}

function notWhatWasShown(request: NextRequest) {
  const response = apiError(request, {
    code: "CONFLICT",
    message:
      "This invoice has changed since you opened it, or was already sent, so it was not sent. Check it, then send it if it still needs to go.",
    status: 409,
  });
  // The same key may send it once the invoice has been checked.
  response.headers.set("X-RestoreAssist-Idempotency-No-Cache", "true");
  return response;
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
  return withIdempotency(request, userId, async (rawBody) => {
    try {
      const { id } = await params;
      const shown = shownVersion(rawBody);
      if (!shown) return notWhatWasShown(request);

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

      // What goes out is what the person pressing Send was looking at.
      if (invoice.updatedAt.getTime() !== shown.getTime()) {
        return notWhatWasShown(request);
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
      // predictable and had no expiry. A resend re-uses the existing token
      // only if it's still present AND hasn't expired; otherwise we
      // rotate so a leaked old link can't be resurrected. A draft always gets
      // a new one: whoever holds an older link may not be this customer.
      const now = Date.now();
      const existingValid =
        !isDraft(invoice.status) &&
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

      // The email goes while this transaction holds the invoice, already marked
      // sent. Until it commits everyone else still sees the invoice as it was,
      // and an edit waits, then is refused, so the figures in the email are the
      // figures on the invoice. A refusal, a timeout or a server that stops
      // undoes the mark and the new link together.
      const mine = await ownRecords(userId);
      /** Marks it sent, with its link and history. Call in a transaction. */
      const markSent = async (tx: Prisma.TransactionClient) => {
        // closeStaleCheckouts is not needed: the balance does not change,
        // and no payment page can be opened for a draft.
        const reserved = await tx.invoice.updateMany({
          where: {
            id,
            ...mine,
            status: invoice.status,
            updatedAt: invoice.updatedAt,
          },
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
          },
        });
        if (reserved.count === 0) throw new ChangedWhileSendingError();

        // Written before the email goes, so a sent invoice always has it.
        const history = await tx.invoiceEmail.create({
          data: {
            invoiceId: id,
            emailType: "SENT",
            recipientEmail: invoice.customerEmail,
            subject: `Invoice ${invoice.invoiceNumber}`,
          },
          select: { id: true },
        });
        await tx.invoiceAuditLog.create({
          data: {
            invoiceId: id,
            userId,
            action: "sent",
            description: `Invoice sent to ${invoice.customerEmail}`,
          },
        });
        return history.id;
      };

      /** Set once the provider has taken the email, which cannot be undone. */
      const delivery: { accepted?: { emailId: string | undefined } } = {};
      let historyId: string;
      try {
        historyId = await prisma.$transaction(
          async (tx) => {
            const began = Date.now();
            const history = await markSent(tx);

            // Too slow so far to hear back from the provider and still save:
            // stop now, while nothing has gone.
            if (Date.now() - began > SAVE_ALLOWANCE_MS / 2) {
              throw new EmailNotSentError("The invoice took too long to save");
            }
            const sent = await withEmailTimeout(
              sendTransactionalEmail({
                from: fromAddress,
                to: invoice.customerEmail,
                subject: `Invoice ${invoice.invoiceNumber} from ${displayName}`,
                html: emailHtml,
                ...(replyTo ? { replyTo } : {}),
              }),
            ).catch((error: unknown) => {
              throw new EmailNotSentError(error);
            });
            if (sent.error) throw new EmailNotSentError(sent.error);
            delivery.accepted = { emailId: sent.data?.id };
            return history;
          },
          { timeout: EMAIL_SEND_TIMEOUT_MS + SAVE_ALLOWANCE_MS },
        ).catch(async (error: unknown) => {
          if (!delivery.accepted) throw error;
          // The customer has the email, but its save was lost and the link in
          // it with that. Save the same again, so the link opens.
          console.error("Invoice emailed, but not saved as sent:", error);
          return prisma.$transaction(markSent);
        });
      } catch (error: unknown) {
        if (delivery.accepted) {
          console.error("Invoice emailed, and still not saved as sent:", error);
          return apiError(request, {
            code: "INTERNAL",
            message:
              "The email went to your customer, but the invoice could not be marked as sent, so its link may not open. Reload this page. If it does not say sent, send it again and tell your customer to use the newer email.",
            status: 500,
            err: error,
            stage: "send-save",
          });
        }
        if (error instanceof ChangedWhileSendingError) {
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
        if (!(error instanceof EmailNotSentError)) throw error;
        // RA-786: do not leak raw provider messages to clients
        console.error("Email send error:", error.reason);
        return apiError(request, {
          code: "UPSTREAM_FAILED",
          message: isEmailConfigError(error.message)
            ? "Email service misconfigured — check MAILTRAP_API_KEY and SENDER_EMAIL (verified domain)."
            : "Failed to send invoice email. Please try again shortly.",
          status: 503,
          err: error.reason,
          stage: "send-email",
        });
      }

      // The email has gone. Failing to note the provider's reference must not
      // read as a failed send, or the customer is sent it twice.
      const emailId = delivery.accepted?.emailId;
      if (emailId) {
        await prisma.invoiceEmail
          .update({ where: { id: historyId }, data: { resendEmailId: emailId } })
          .catch((error: unknown) => {
            console.error("Invoice sent, but its email reference was not saved:", error);
          });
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
