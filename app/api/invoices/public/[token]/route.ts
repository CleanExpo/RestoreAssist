/**
 * GET /api/invoices/public/[token]
 * Unauthenticated public invoice viewer data (token + expiry gated).
 */

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import { applyRateLimit } from "@/lib/rate-limiter";
import { shownDiscountCents } from "@/lib/invoices/calc";
import { isChargeable } from "@/lib/invoices/chargeable";
import { withAppliedCredit } from "@/lib/invoices/credit-evidence";
import { isPublicTokenValid } from "@/lib/invoices/public-token";
import { howToPayForInvoice } from "@/lib/invoices/payment-settings";
import { reportError } from "@/lib/observability-report";
import { getInvoiceOnlinePayment } from "@/lib/invoices/online-payment-availability";
import { getFinancePartnerUrl } from "@/lib/invoices/finance-link";
import {
  PUBLIC_INVOICE_SELECT,
  type PublicInvoiceDto,
} from "@/lib/invoices/public-invoice-dto";
import { invoiceSeller } from "@/lib/invoices/invoice-seller";

/** The applied credit could not be read, so the figures can't be shown. */
class FiguresUnavailable extends Error {}

type SelectedInvoice = NonNullable<
  Awaited<ReturnType<typeof prisma.invoice.findFirst<{ select: typeof PUBLIC_INVOICE_SELECT }>>>
>;

/**
 * Build the public response shape by picking each allowlisted field by
 * name. Never rest-spread the Prisma result — a new column on the
 * Invoice model is not automatically included here, and the explicit
 * allowlist catches the "I added a field to Invoice, where did it
 * appear" foot-gun.
 *
 * `publicToken` is consumed for validation only; it is never emitted.
 * `publicTokenExpiresAt` is renamed to `expiresAt`. `user` is renamed
 * to `contractor`.
 */
function toPublicInvoiceDto(
  invoice: SelectedInvoice,
  creditedCents: number,
): PublicInvoiceDto {
  return {
    id: invoice.id,
    invoiceNumber: invoice.invoiceNumber,
    status: invoice.status,
    invoiceDate: invoice.invoiceDate,
    dueDate: invoice.dueDate,
    customerName: invoice.customerName,
    customerEmail: invoice.customerEmail,
    customerAddress: invoice.customerAddress,
    customerABN: invoice.customerABN,
    subtotalExGST: invoice.subtotalExGST,
    gstAmount: invoice.gstAmount,
    totalIncGST: invoice.totalIncGST,
    discountCents: shownDiscountCents(invoice),
    shippingCents: invoice.shippingAmount ?? 0,
    creditedCents,
    amountPaid: invoice.amountPaid,
    amountDue: invoice.amountDue,
    currency: invoice.currency,
    terms: invoice.terms,
    footer: invoice.footer,
    lineItems: invoice.lineItems.map((li) => ({
      id: li.id,
      description: li.description,
      category: li.category,
      quantity: li.quantity,
      unitPrice: li.unitPrice,
      subtotal: li.subtotal,
      gstRate: li.gstRate,
      gstAmount: li.gstAmount,
      total: li.total,
      sortOrder: li.sortOrder,
    })),
    // Reshaped to the same six business fields as before; only the source
    // changed, from the staff member to the business (invoiceSeller).
    contractor: invoice.user ? publicContractor(invoice.user) : null,
    expiresAt: invoice.publicTokenExpiresAt,
  };
}

function publicContractor(user: Parameters<typeof invoiceSeller>[0]) {
  const seller = invoiceSeller(user);
  return {
    businessName: seller.businessName,
    businessABN: seller.businessABN,
    businessAddress: seller.businessAddress,
    businessPhone: seller.businessPhone,
    businessEmail: seller.businessEmail,
    businessLogo: seller.businessLogo,
  };
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> },
) {
  try {
    const rateLimited = await applyRateLimit(request, {
      maxRequests: 60,
      prefix: "invoice-public",
    });
    if (rateLimited) return rateLimited;

    const { token } = await params;
    if (!token?.trim() || token.length < 16 || token.length > 128) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Invoice not found",
        status: 404,
      });
    }

    // The credit is read at the same moment as the invoice, so the figures the
    // customer sees add up.
    const { invoice, credited } = await prisma.$transaction(
      async (tx) => {
        const invoice = await tx.invoice.findFirst({
          where: { publicToken: token },
          // Narrow public DTO — see lib/invoices/public-invoice-dto.ts.
          // The SELECT shape is one of two lines of defence. The second is
          // the explicit allowlisted transformer `toPublicInvoiceDto` above,
          // which picks fields by name rather than rest-spreading the
          // Prisma result. A new column on the Invoice model is not
          // automatically included; if a future field is added to the
          // SELECT, the regression test in this folder pins the
          // forbidden-field complement to catch staff-only leaks.
          select: PUBLIC_INVOICE_SELECT,
        });
        // Without the credit the figures would not add up, so a failure here
        // is an answer to ask for again, not an invoice with no credit.
        const credited =
          invoice &&
          (await withAppliedCredit(tx, invoice).catch((error: unknown) => {
            throw new FiguresUnavailable("Applied credit could not be read", { cause: error });
          }));
        return { invoice, credited };
      },
      { isolationLevel: "RepeatableRead" },
    );

    const check = isPublicTokenValid(invoice, token);
    if (!check.valid) {
      return apiError(request, {
        code: "NOT_FOUND",
        message:
          check.reason === "expired"
            ? "This invoice link has expired. Contact the sender for a new link."
            : "Invoice not found",
        status: 404,
      });
    }

    // Soft-mark viewed (best-effort; never fail the response). A payment can
    // land at the same moment, so Viewed replaces Sent and nothing else.
    const viewedDate = new Date();
    void prisma.invoice
      .updateMany({
        where: { id: invoice!.id, status: "SENT" },
        data: { viewedDate, status: "VIEWED" },
      })
      .then(({ count }) =>
        count > 0
          ? undefined
          : prisma.invoice.updateMany({
              where: {
                id: invoice!.id,
                viewedDate: null,
                status: { in: ["VIEWED", "PARTIALLY_PAID", "OVERDUE"] },
              },
              data: { viewedDate },
            }),
      )
      .catch(() => undefined);

    // Payment options for the person holding the link: a yes/no for online
    // payment (never the reason, which is the restorer's business) and the
    // optional finance partner link. Kept beside the DTO, not in it, so the
    // allowlisted invoice shape is unchanged.
    const dto = toPublicInvoiceDto(invoice!, credited?.creditedCents ?? 0);
    // The checkout's own rule, so Pay now never shows on an invoice it refuses.
    // Best-effort: a failed payment lookup hides Pay now; it never stops the
    // homeowner seeing the invoice.
    const payable = credited !== null && isChargeable(credited);
    let online = false;
    if (payable) {
      try {
        const owner = await prisma.invoice.findUnique({
          where: { id: dto.id },
          select: { workspaceId: true, userId: true, createdAt: true },
        });
        online = owner ? (await getInvoiceOnlinePayment(owner)).available : false;
      } catch (err) {
        console.error("[invoice-public] payment availability lookup failed:", err);
        online = false;
      }
    }
    // How to pay: the owner id is read here, server-side, and never emitted.
    const payee = await prisma.invoice.findUnique({
      where: { id: dto.id },
      select: {
        userId: true,
        createdAt: true,
        invoiceNumber: true,
        status: true,
        amountDue: true,
      },
    });
    // Best-effort, like the online payment check above.
    const howToPay = payee
      ? await howToPayForInvoice(payee).catch((err: unknown) => {
          reportError(err, { stage: "invoice-public-how-to-pay" });
          return [];
        })
      : [];
    return NextResponse.json({
      invoice: { ...dto, howToPay },
      payment: {
        online,
        financeUrl: payable ? getFinancePartnerUrl(dto.amountDue, dto.currency) : null,
      },
    });
  } catch (err) {
    if (err instanceof FiguresUnavailable) {
      const response = apiError(request, {
        code: "UPSTREAM_FAILED",
        message: "We could not load this invoice's figures just now. Please try again in a minute.",
        status: 503,
        err,
        stage: "invoice-public-credit",
      });
      response.headers.set("Retry-After", "60");
      return response;
    }
    return fromException(request, err, { stage: "invoice-public-get" });
  }
}
