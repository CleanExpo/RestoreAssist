/**
 * POST /api/invoices/public/[token]/checkout
 *
 * Lets the person holding a valid public invoice link (the homeowner) pay
 * online. Founder, 17/12/2026: the homeowner pays where they watch their job,
 * and the money goes to the restorer's own Stripe account.
 *
 * Same rules as the signed-in checkout (app/api/invoices/[id]/checkout):
 *   - off unless online payment is available for the invoice's own business
 *     (flag on, PAYMENTS add-on, connected Stripe account, charges enabled);
 *   - direct charge on the restorer's connected account, no application fee;
 *   - metadata.userId is the invoice owner, so the existing Stripe webhook
 *     reconciles the payment exactly as for a staff-started checkout;
 *   - only an invoice the webhook can record is charged (isChargeable);
 *   - one payable session per invoice, shared with the signed-in checkout
 *     (openInvoiceCheckout). That is what stops a double payment. The
 *     Idempotency-Key header is optional and only replays the answer to a
 *     repeated request.
 * Public-route rules: token + expiry checked by isPublicTokenValid, rate
 * limited, and nothing about the invoice beyond the checkout URL is returned.
 */

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { stripe } from "@/lib/stripe";
import { withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import { applyRateLimit } from "@/lib/rate-limiter";
import { isChargeable } from "@/lib/invoices/chargeable";
import { withAppliedCredit } from "@/lib/invoices/credit-evidence";
import { openInvoiceCheckout } from "@/lib/invoices/checkout-session";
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
        createdAt: true,
        status: true,
        totalIncGST: true,
        amountPaid: true,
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

    if (invoice.status === "PAID") {
      return apiError(request, { code: "VALIDATION", message: "This invoice has already been paid.", status: 400 });
    }
    if (!isChargeable(await withAppliedCredit(prisma, invoice))) {
      return apiError(request, { code: "VALIDATION", message: NOT_AVAILABLE, status: 400 });
    }

    const onlinePayment = await getInvoiceOnlinePayment(invoice);
    if (!onlinePayment.available) {
      return apiError(request, { code: "FEATURE_UNAVAILABLE", message: NOT_AVAILABLE, status: 409 });
    }

    // Awaited, so a Stripe or database failure is answered by the catch below.
    return await withIdempotency(request, `invoice-public:${invoice.id}`, async () => {
      const returnBase = `${APP_URL}/invoices/public/${encodeURIComponent(token)}`;
      const metadata = {
        type: "invoice",
        invoiceId: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        userId: invoice.userId,
        workspaceId: onlinePayment.workspaceId,
        initiatedBy: "public_link",
      };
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
        audit: {
          userId: null,
          description: "Stripe checkout session created from the public invoice link",
          metadata: { initiatedBy: "public_link" },
        },
      });
      if (!checkout.ok) {
        const conflict = apiError(request, { code: "CONFLICT", message: checkout.message, status: 409 });
        // It may be different in a minute: do not replay this answer.
        conflict.headers.set("X-RestoreAssist-Idempotency-No-Cache", "true");
        return conflict;
      }

      return NextResponse.json({ url: checkout.url });
    });
  } catch (error) {
    return fromException(request, error, { stage: "invoice-public-checkout" });
  }
}
