/**
 * POST /api/invoices/public/[token]/checkout
 *
 * Lets the person holding a valid public invoice link (the homeowner) pay
 * online. Founder, 17/12/2026: the homeowner pays where they watch their job,
 * and the money goes to the restorer's own Stripe account.
 *
 * Same rules as the signed-in checkout (app/api/invoices/[id]/checkout):
 *   - off unless online payment is available for the invoice's own workspace
 *     (flag on, PAYMENTS add-on, connected Stripe account, charges enabled);
 *   - direct charge on the restorer's connected account, no application fee;
 *   - metadata.userId is the invoice owner, so the existing Stripe webhook
 *     reconciles the payment exactly as for a staff-started checkout.
 * Public-route rules: token + expiry checked by isPublicTokenValid, rate
 * limited, Idempotency-Key required, and nothing about the invoice beyond the
 * checkout URL is returned.
 */

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { stripe } from "@/lib/stripe";
import { isDraft, isCancelled } from "@/lib/invoice-status";
import { withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import { applyRateLimit } from "@/lib/rate-limiter";
import { isPublicTokenValid } from "@/lib/invoices/public-token";
import { getInvoiceOnlinePayment } from "@/lib/invoices/online-payment-availability";
import { readEnv } from "@/lib/env";

const APP_URL = readEnv("NEXTAUTH_URL") || "https://restoreassist.app";

const NOT_AVAILABLE =
  "Online payment is not available for this invoice. Please contact the business that sent it.";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> },
) {
  try {
    const rateLimited = await applyRateLimit(request, {
      maxRequests: 10,
      prefix: "invoice-public-checkout",
    });
    if (rateLimited) return rateLimited;

    const { token } = await params;
    if (!token?.trim() || token.length < 16 || token.length > 128) {
      return apiError(request, { code: "NOT_FOUND", message: "Invoice not found", status: 404 });
    }

    const invoice = await prisma.invoice.findFirst({
      where: { publicToken: token },
      select: {
        id: true,
        userId: true,
        workspaceId: true,
        status: true,
        amountDue: true,
        currency: true,
        invoiceNumber: true,
        customerName: true,
        customerEmail: true,
        publicToken: true,
        publicTokenExpiresAt: true,
      },
    });

    const check = isPublicTokenValid(invoice, token);
    if (!check.valid || !invoice) {
      return apiError(request, {
        code: "NOT_FOUND",
        message:
          check.reason === "expired"
            ? "This invoice link has expired. Contact the sender for a new link."
            : "Invoice not found",
        status: 404,
      });
    }

    if (isDraft(invoice.status) || isCancelled(invoice.status)) {
      return apiError(request, { code: "VALIDATION", message: NOT_AVAILABLE, status: 400 });
    }
    if (invoice.status === "PAID" || invoice.amountDue <= 0) {
      return apiError(request, { code: "VALIDATION", message: "This invoice has already been paid.", status: 400 });
    }

    const onlinePayment = await getInvoiceOnlinePayment(invoice);
    if (!onlinePayment.available) {
      return apiError(request, { code: "FEATURE_UNAVAILABLE", message: NOT_AVAILABLE, status: 409 });
    }

    return withIdempotency(request, `invoice-public:${invoice.id}`, async () => {
      const returnBase = `${APP_URL}/invoices/public/${encodeURIComponent(token)}`;
      const metadata = {
        type: "invoice",
        invoiceId: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        userId: invoice.userId,
        workspaceId: onlinePayment.workspaceId,
        initiatedBy: "public_link",
      };
      const checkoutSession = await stripe.checkout.sessions.create(
        {
          mode: "payment",
          customer_email: invoice.customerEmail,
          line_items: [
            {
              price_data: {
                currency: invoice.currency.toLowerCase(),
                unit_amount: invoice.amountDue,
                product_data: {
                  name: `Invoice ${invoice.invoiceNumber}`,
                  description: `Payment for invoice ${invoice.invoiceNumber}`,
                  metadata: { invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber },
                },
              },
              quantity: 1,
            },
          ],
          metadata,
          success_url: `${returnBase}?payment=success`,
          cancel_url: `${returnBase}?payment=cancelled`,
          payment_intent_data: { metadata },
        },
        { stripeAccount: onlinePayment.stripeAccountId },
      );

      await prisma.invoiceAuditLog.create({
        data: {
          invoiceId: invoice.id,
          userId: null,
          action: "checkout_created",
          description: "Stripe checkout session created from the public invoice link",
          metadata: {
            sessionId: checkoutSession.id,
            amount: invoice.amountDue,
            connectedAccountId: onlinePayment.stripeAccountId,
            initiatedBy: "public_link",
          },
        },
      });

      return NextResponse.json({ url: checkoutSession.url });
    });
  } catch (error) {
    return fromException(request, error, { stage: "invoice-public-checkout" });
  }
}
