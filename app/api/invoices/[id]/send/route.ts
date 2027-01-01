import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ownRecords } from "@/lib/auth/own-records";
import { generateInvoiceSentEmail } from "@/lib/invoices/email-templates";
import { invoiceIssuer } from "@/lib/invoices/invoice-issuer";
import { billingTimeZone } from "@/lib/invoices/billing-day";
import { onBusinessDays } from "@/lib/invoices/written-day";
import { isDraft } from "@/lib/invoice-status";
import { withIdempotency } from "@/lib/idempotency";
import { closeStaleCheckouts } from "@/lib/invoices/checkout-session";
import { mintPublicToken } from "@/lib/invoices/public-token";
import { apiError, fromException } from "@/lib/api-errors";
import { isEmailServiceConfigured } from "@/lib/email/resolve-platform-config";
import { sendTransactionalEmail } from "@/lib/email/send-transactional";
import { SENDING_MS } from "@/lib/invoices/sending";
import {
  EMAIL_SEND_TIMEOUT_MS,
  getFromEmail,
  withEmailTimeout,
} from "@/lib/email";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import { EMAIL_NOT_CONFIRMED } from "@/lib/invoices/email-not-confirmed";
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

/** The invoice is not the version that was read. */
class ChangedWhileSendingError extends Error {}

/** Another request is sending it, and has not been answered yet. */
class AlreadySendingError extends Error {}


/**
 * True only when the provider said no. A timeout, a dropped connection or a
 * success without a receipt can all follow an email that went.
 */
function wasRefused(error: { name?: string }): boolean {
  return error.name === "not_configured" || /^mailtrap_4\d\d$/.test(error.name ?? "");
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
      const issuer = await invoiceIssuer(invoice);
      const seller = issuer?.seller ?? invoiceSeller(invoice.user);
      const displayName = seller.businessName;
      const replyTo = seller.businessEmail || undefined;

      // Always send from the verified Mailtrap sender. Using the
      // technician's personal/business mailbox as `from` fails delivery
      // unless that domain is verified on the Mailtrap account.
      const fromAddress = getFromEmail();

      const dated = onBusinessDays(invoice, issuer?.timeZone ?? (await billingTimeZone(userId)));
      const emailHtml = generateInvoiceSentEmail({
        invoiceNumber: invoice.invoiceNumber,
        invoiceDate: dated.invoiceDate,
        dueDate: dated.dueDate,
        totalIncGST: invoice.totalIncGST,
        amountDue: invoice.amountDue,
        customerName: invoice.customerName,
        publicToken,
        businessName: displayName,
        businessEmail: seller.businessEmail || undefined,
        businessPhone: seller.businessPhone || undefined,
        appUrl: process.env.NEXT_PUBLIC_APP_URL || "https://restoreassist.app",
      });

      // Marked sent, with the link and its history, before the email goes. From
      // here an edit is refused, so the figures in the email are the figures on
      // the invoice, and the link in it opens whatever happens next.
      const mine = await ownRecords(userId);
      const sentDate = new Date();
      let attempt: { emailId: string; auditId: string; updatedAt: Date };
      try {
        attempt = await prisma.$transaction(async (tx) => {
          // closeStaleCheckouts is not needed here: the balance does not
          // change, and no payment page can be opened for a draft.
          const reserved = await tx.invoice.updateMany({
            where: {
              id,
              ...mine,
              status: invoice.status,
              updatedAt: invoice.updatedAt,
            },
            data: {
              status: "SENT",
              sentDate,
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
          // Asked with the invoice held, so two people pressing Send at once
          // are answered one after the other.
          const sending = await tx.invoiceEmail.findFirst({
            where: {
              invoiceId: id,
              emailType: "SENT",
              resendEmailId: null,
              sentAt: { gt: new Date(Date.now() - SENDING_MS) },
            },
            select: { id: true },
          });
          if (sending) throw new AlreadySendingError();
          const { updatedAt } = await tx.invoice.findUniqueOrThrow({
            where: { id },
            select: { updatedAt: true },
          });
          const email = await tx.invoiceEmail.create({
            data: {
              invoiceId: id,
              emailType: "SENT",
              recipientEmail: invoice.customerEmail,
              subject: `Invoice ${invoice.invoiceNumber}`,
            },
            select: { id: true },
          });
          const audit = await tx.invoiceAuditLog.create({
            data: {
              invoiceId: id,
              userId,
              action: "sent",
              // Until the email service says it has it. If this stops before
              // then, the history and the lists don't claim that it went.
              description: `Sending the invoice to ${invoice.customerEmail}: not confirmed yet`,
            },
            select: { id: true },
          });
          return { emailId: email.id, auditId: audit.id, updatedAt };
        });
      } catch (error: unknown) {
        if (error instanceof AlreadySendingError) {
          const response = apiError(request, {
            code: "CONFLICT",
            message:
              "This invoice is being sent right now, so it was not sent again. Check it in a minute.",
            status: 409,
          });
          response.headers.set("X-RestoreAssist-Idempotency-No-Cache", "true");
          return response;
        }
        if (!(error instanceof ChangedWhileSendingError)) throw error;
        return notWhatWasShown(request);
      }

      const sent = await withEmailTimeout(
        sendTransactionalEmail({
          from: fromAddress,
          to: invoice.customerEmail,
          subject: `Invoice ${invoice.invoiceNumber} from ${displayName}`,
          html: emailHtml,
          ...(replyTo ? { replyTo } : {}),
        }),
        // Longer than the send's own limit, which says what went wrong.
        EMAIL_SEND_TIMEOUT_MS + 1_000,
      ).catch((error: unknown) => ({
        data: null,
        error: { name: "send_failed", message: String(error) },
      }));

      if (sent.error && wasRefused(sent.error)) {
        // RA-786: do not leak raw provider messages to clients
        console.error("Email send error:", sent.error);
        // Nothing went, so it is as it was before, and its history doesn't say
        // it was sent. The version goes back too, unless something else, such
        // as a sync, has saved the invoice since. One paid or sent again since
        // keeps its status.
        await prisma.$transaction(async (tx) => {
          const undo = (untouched: boolean, sameLink: boolean) =>
            tx.invoice.updateMany({
              where: {
                id,
                status: "SENT",
                sentDate,
                amountPaid: invoice.amountPaid,
                ...(untouched ? { updatedAt: attempt.updatedAt } : {}),
                ...(sameLink ? { publicToken } : {}),
              },
              data: {
                status: invoice.status,
                sentDate: invoice.sentDate,
                // A link changed since this began stays as it was changed.
                ...(sameLink
                  ? {
                      publicToken: invoice.publicToken,
                      publicTokenExpiresAt: invoice.publicTokenExpiresAt,
                      publicTokenRotatedAt: invoice.publicTokenRotatedAt,
                    }
                  : {}),
                ...(untouched ? { updatedAt: invoice.updatedAt } : {}),
              },
            });
          if (
            (await undo(true, true)).count === 0 &&
            (await undo(false, true)).count === 0
          ) {
            await undo(false, false);
          }
          // One paid or opened meanwhile keeps its status, but it still wasn't
          // sent just now.
          await tx.invoice.updateMany({
            where: { id, sentDate },
            data: { sentDate: invoice.sentDate },
          });
          await tx.invoiceEmail.delete({ where: { id: attempt.emailId } });
          await tx.invoiceAuditLog.delete({ where: { id: attempt.auditId } });
        });
        // It could be paid online while it was marked sent. A draft cannot.
        await closeStaleCheckouts(id);
        return apiError(request, {
          code: "UPSTREAM_FAILED",
          message: isEmailConfigError(sent.error.message ?? "")
            ? "Email service misconfigured — check MAILTRAP_API_KEY and SENDER_EMAIL (verified domain)."
            : "Failed to send invoice email. Please try again shortly.",
          status: 503,
          err: sent.error,
          stage: "send-email",
        });
      }

      if (sent.error || !sent.data?.id) {
        // It may have gone. Sending it again could be a second email, so the
        // invoice stays sent and the person is told to find out first. This
        // answer is kept under the key, so a retry does not send either.
        console.error("Invoice email not confirmed:", sent.error);
        return NextResponse.json({ success: true, confirmed: false, message: EMAIL_NOT_CONFIRMED });
      }

      // Without this a bounce or a delivery cannot be matched to the invoice.
      const emailId = sent.data.id;
      const saveReference = async () =>
        prisma.$transaction([
          prisma.invoiceEmail.update({
            where: { id: attempt.emailId },
            data: { resendEmailId: emailId },
            select: { id: true },
          }),
          prisma.invoiceAuditLog.update({
            where: { id: attempt.auditId },
            data: { description: `Invoice sent to ${invoice.customerEmail}` },
            select: { id: true },
          }),
        ]);
      await saveReference()
        .catch(saveReference)
        .catch((error: unknown) =>
          console.error("Invoice emailed, but its reference was not saved:", error),
        );

      return NextResponse.json({
        success: true,
        confirmed: true,
        message: "Invoice sent successfully",
        emailId,
      });
    } catch (error: unknown) {
      console.error("Error sending invoice:", error);
      return fromException(request, error, { stage: "send" });
    }
  });
}
