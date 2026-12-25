import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ownRecords } from "@/lib/auth/own-records";
import { stripe } from "@/lib/stripe";
import { getStatusConfig, isDraft, isFinal } from "@/lib/invoice-status";
import { withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import { isChargeable } from "@/lib/invoices/chargeable";
import { withAppliedCredit } from "@/lib/invoices/credit-evidence";
import { openInvoiceCheckout } from "@/lib/invoices/checkout-session";
import {
  INVOICE_ONLINE_PAYMENT_UNAVAILABLE_MESSAGE,
  isInvoiceOnlinePaymentEnabled,
} from "@/lib/invoices/online-payment";
import {
  ONLINE_PAYMENT_REASON_MESSAGES,
  getInvoiceOnlinePayment,
} from "@/lib/invoices/online-payment-availability";
import { assertMoneyViewer } from "@/lib/auth/redact-money";

const APP_URL = process.env.NEXTAUTH_URL || "https://restoreassist.app";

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
  // P1-MNY-00 / P1-MNY-01: off unless INVOICE_ONLINE_PAYMENT_ENABLED is
  // exactly "true". Refuse before any Stripe call.
  if (!isInvoiceOnlinePaymentEnabled()) {
    return apiError(request, {
      code: "FEATURE_UNAVAILABLE",
      message: INVOICE_ONLINE_PAYMENT_UNAVAILABLE_MESSAGE,
      status: 409,
    });
  }
  const userId = session.user.id;
  const { id } = await params;

  // RA-1266: an Idempotency-Key, when sent, replays the answer to a repeated
  // request. It is optional; openInvoiceCheckout is what keeps one payable
  // session per invoice.
  return withIdempotency(request, userId, async () => {
    try {
      // Check if invoice exists and belongs to user
      const invoice = await prisma.invoice.findUnique({
        where: {
          id,
          ...(await ownRecords(userId)),
        },
        include: {
          // Only parent scalars are read below; lineItems are minimally
          // selected to keep the relation contract explicit (CLAUDE.md rule 4).
          lineItems: {
            orderBy: { sortOrder: "asc" },
            select: { id: true },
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

      // isChargeable is the rule; the checks before it only give a clearer reason.
      if (isDraft(invoice.status)) {
        return apiError(request, {
          code: "VALIDATION",
          message:
            "Cannot create checkout for draft invoices. Please send the invoice first.",
          status: 400,
        });
      }

      if (invoice.status === "PAID") {
        return apiError(request, {
          code: "VALIDATION",
          message: "This invoice has already been paid",
          status: 400,
        });
      }

      if (isFinal(invoice.status)) {
        return apiError(request, {
          code: "VALIDATION",
          message: `This invoice is ${getStatusConfig(invoice.status).label.toLowerCase()}, so it cannot be paid online`,
          status: 400,
        });
      }

      if (!isChargeable(await withAppliedCredit(prisma, invoice))) {
        return apiError(request, {
          code: "VALIDATION",
          message:
            invoice.amountDue <= 0
              ? "This invoice has nothing owing"
              : "The amount paid and the amount owing do not add up to the invoice total, so a card payment could not be recorded. Record the payment on the invoice instead.",
          status: 400,
        });
      }

      // P1-MNY-01: the money must go to the firm. Only the invoice's own
      // business counts, and it needs the PAYMENTS add-on and a connected
      // Stripe account with charges enabled.
      const onlinePayment = await getInvoiceOnlinePayment(invoice);
      if (!onlinePayment.available) {
        return apiError(request, {
          code: "FEATURE_UNAVAILABLE",
          message: ONLINE_PAYMENT_REASON_MESSAGES[onlinePayment.reason],
          status: 409,
        });
      }

      // Direct charge on the firm's connected account ({ stripeAccount }),
      // with no application fee: RestoreAssist takes nothing from it.
      const checkout = await openInvoiceCheckout({
        stripe,
        stripeAccountId: onlinePayment.stripeAccountId,
        invoice,
        params: {
          mode: "payment",
          customer_email: invoice.customerEmail,
          line_items: [
            {
              price_data: {
                currency: invoice.currency.toLowerCase(),
                unit_amount: invoice.amountDue, // Already in cents
                product_data: {
                  name: `Invoice ${invoice.invoiceNumber}`,
                  description: `Payment for invoice ${invoice.invoiceNumber} - ${invoice.customerName}`,
                  metadata: {
                    invoiceId: invoice.id,
                    invoiceNumber: invoice.invoiceNumber,
                  },
                },
              },
              quantity: 1,
            },
          ],
          metadata: {
            type: "invoice",
            invoiceId: invoice.id,
            invoiceNumber: invoice.invoiceNumber,
            userId,
            workspaceId: onlinePayment.workspaceId,
          },
          success_url: `${APP_URL}/dashboard/invoices/${invoice.id}?payment=success`,
          cancel_url: `${APP_URL}/dashboard/invoices/${invoice.id}?payment=cancelled`,
          payment_intent_data: {
            metadata: {
              type: "invoice",
              invoiceId: invoice.id,
              invoiceNumber: invoice.invoiceNumber,
              userId,
              workspaceId: onlinePayment.workspaceId,
            },
          },
        },
        audit: {
          userId,
          description: "Stripe checkout session created for online payment",
        },
      });
      if (!checkout.ok) {
        const conflict = apiError(request, {
          code: "CONFLICT",
          message: checkout.message,
          status: 409,
        });
        // It may be different in a minute: do not replay this answer.
        conflict.headers.set("X-RestoreAssist-Idempotency-No-Cache", "true");
        return conflict;
      }

      return NextResponse.json({
        sessionId: checkout.sessionId,
        url: checkout.url,
      });
    } catch (error: any) {
      console.error("Error creating checkout session:", error);
      return fromException(request, error, { stage: "checkout" });
    }
  });
}
