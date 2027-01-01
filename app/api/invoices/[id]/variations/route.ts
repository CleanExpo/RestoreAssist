import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  calculateInvoiceTotals,
  dollarsToCents,
  lineSubtotalCents,
} from "@/lib/invoices/calc";
import {
  getGstTreatmentForCurrency,
  resolveLineGstRatePercent,
} from "@/lib/gst-rules";
import { inheritGstRate } from "@/lib/invoices/inherit-gst-rate";
import { MAX_CENTS, totalTooLarge, validateAdjustments } from "@/lib/invoices/validate-adjustments";
import { strictNumber } from "@/lib/invoices/strict-number";
import { withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import { assertFinancialWriter } from "@/lib/auth/assert-tenancy";
import { ownRecords } from "@/lib/auth/own-records";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import {
  invoiceSequenceScope,
  issueInvoiceNumber,
} from "@/lib/invoices/invoice-number";
import { billingToday, daysLater, inBusinessDays } from "@/lib/invoices/billing-day";

// GET /api/invoices/[id]/variations - Get invoice variations
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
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

    const { id } = await params;

    // Get original invoice
    const invoice = await prisma.invoice.findUnique({
      where: {
        id,
        ...(await ownRecords(session.user.id)),
      },
    });

    if (!invoice) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Invoice not found",
        status: 404,
      });
    }

    // Get all variations of this invoice
    const variationsInclude = {
      lineItems: {
        orderBy: { sortOrder: "asc" } as const,
        select: {
          id: true,
          description: true,
          category: true,
          quantity: true,
          unitPrice: true,
          xeroAccountCode: true,
          subtotal: true,
          gstRate: true,
          gstAmount: true,
          total: true,
          discountAmount: true,
          sortOrder: true,
          invoiceId: true,
          estimateLineItemId: true,
          createdAt: true,
        },
      },
      payments: {
        select: {
          id: true,
          amount: true,
          currency: true,
          paymentMethod: true,
          paymentDate: true,
          reference: true,
          notes: true,
          stripePaymentIntentId: true,
          stripeChargeId: true,
          externalPaymentId: true,
          externalProvider: true,
          webhookEventId: true,
          reconciled: true,
          reconciledAt: true,
          reconciledBy: true,
          invoiceId: true,
          userId: true,
          createdAt: true,
          updatedAt: true,
        },
      },
    };

    const variations = await prisma.invoice.findMany({
      where: {
        originalInvoiceId: id,
        ...(await ownRecords(session.user.id)),
      },
      include: variationsInclude,
      orderBy: {
        createdAt: "asc",
      },
      take: 200,
    });

    // If this invoice is itself a variation, get the original and all siblings
    let original = null;
    let allVariations = variations;

    if (invoice.originalInvoiceId) {
      original = await prisma.invoice.findUnique({
        where: {
          id: invoice.originalInvoiceId,
          ...(await ownRecords(session.user.id)),
        },
        include: variationsInclude,
      });

      // The same refusal POST gives: never show an original held elsewhere.
      if (!original) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Invoice not found",
          status: 404,
        });
      }

      // Get all variations of the original
      allVariations = await prisma.invoice.findMany({
        where: {
          originalInvoiceId: invoice.originalInvoiceId,
          ...(await ownRecords(session.user.id)),
        },
        include: variationsInclude,
        orderBy: {
          createdAt: "asc",
        },
        take: 200,
      });
    }

    const [first] = await inBusinessDays(session.user.id, [original ?? invoice]);
    return NextResponse.json({
      original: first,
      variations: await inBusinessDays(session.user.id, allVariations),
    });
  } catch (error) {
    console.error("Error fetching invoice variations:", error);
    return fromException(request, error, { stage: "list-variations" });
  }
}

// POST /api/invoices/[id]/variations - Create invoice variation (change order)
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
  // Creating a money record is an owner or manager action. The role is read
  // from the database (a JWT role can be stale), before the body is parsed.
  const moneyGate = await assertFinancialWriter(session);
  if (!moneyGate.ok) {
    return apiError(request, {
      code: moneyGate.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
      message: moneyGate.reason,
      status: moneyGate.status,
    });
  }
  const { id } = await params;

  // RA-1266: Idempotency-Key prevents duplicate variation orders — a
  // double-submit would create two variation invoices against the same
  // base, each issued to the customer.
  return withIdempotency(request, userId, async (rawBody) => {
    try {
      let body: any;
      try {
        body = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid JSON body",
          status: 400,
        });
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid JSON body",
          status: 400,
        });
      }
      const {
        notes,
        lineItems,
        discountAmount,
        discountPercentage,
        shippingAmount,
        terms,
      } = body;

      if (!Array.isArray(lineItems) || lineItems.length === 0) {
        return apiError(request, {
          code: "VALIDATION",
          message: "At least one line item is required",
          status: 400,
        });
      }

      for (let index = 0; index < lineItems.length; index++) {
        const item = lineItems[index];
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          return apiError(request, {
            code: "VALIDATION",
            message: `Line item ${index + 1} must be a line`,
            fields: { [`lineItems.${index}`]: "Must be a line" },
            status: 400,
          });
        }
        const quantity = strictNumber(item.quantity);
        const unitPriceDollars = strictNumber(item.unitPrice);
        if (!Number.isFinite(quantity) || quantity < 0) {
          return apiError(request, {
            code: "VALIDATION",
            message: `Line item ${index + 1} has an invalid quantity — must be a non-negative number`,
            status: 400,
          });
        }
        if (!Number.isFinite(unitPriceDollars)) {
          return apiError(request, {
            code: "VALIDATION",
            message: `Line item ${index + 1} has an invalid unit price`,
            status: 400,
          });
        }
        // Allow omitted gstRate (resolved via parent inherit below). Explicit
        // 0 must remain valid — never coerce with `|| 10` (RA-7096).
        if (
          item.gstRate !== undefined &&
          item.gstRate !== null &&
          (!Number.isFinite(Number(item.gstRate)) || Number(item.gstRate) < 0)
        ) {
          return apiError(request, {
            code: "VALIDATION",
            message: `Line item ${index + 1} has an invalid GST rate`,
            status: 400,
          });
        }
        if (
          typeof item.description !== "string" ||
          !item.description.trim()
        ) {
          return apiError(request, {
            code: "VALIDATION",
            message: `Line item ${index + 1} requires a description`,
            status: 400,
          });
        }
      }

      // RA-9280: a variation always belongs to the original invoice. Opened from
      // another variation, it is still priced, addressed and logged against the
      // original, never against the variation it was opened from.
      const records = await ownRecords(userId);
      const readInvoice = (invoiceId: string) =>
        prisma.invoice.findUnique({
          where: { id: invoiceId, ...records },
          include: {
            lineItems: {
              orderBy: { sortOrder: "asc" },
              select: { id: true, gstRate: true },
            },
          },
        });
      const opened = await readInvoice(id);
      const originalInvoice = opened?.originalInvoiceId
        ? await readInvoice(opened.originalInvoiceId)
        : opened;

      if (!originalInvoice) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Invoice not found",
          status: 404,
        });
      }

      // The rate comes from the original invoice's own currency, not from the
      // tenant's current country: that document's jurisdiction is fixed at
      // issue. A tenant who moved AU -> NZ must not have last year's AUD
      // invoice re-taxed at 15%.
      const { currency } = originalInvoice;
      if (currency !== "AUD" && currency !== "NZD") {
        return apiError(request, {
          code: "VALIDATION",
          message: "The original invoice must be in AUD or NZD",
          status: 400,
        });
      }
      const gstTreatment = getGstTreatmentForCurrency(currency);

      // RA-7096: with no gstRate, take the original's most common rate exactly
      // as stored, so a GST-free original does not get a taxed variation. A
      // named rate follows the rule every invoice save uses: the document's
      // rate, or GST-free.
      const inheritedGstRate = inheritGstRate(
        originalInvoice.lineItems,
        gstTreatment.ratePercent,
      );
      const lineGstRate = (item: { gstRate?: unknown }) =>
        item.gstRate === undefined ||
        item.gstRate === null ||
        item.gstRate === ""
          ? inheritedGstRate
          : resolveLineGstRatePercent(item.gstRate, gstTreatment);

      const lineItemsForCalc = lineItems.map((item: any) => ({
        quantity: Number(item.quantity),
        unitPrice: dollarsToCents(Number(item.unitPrice)),
        gstRate: lineGstRate(item),
      }));
      const discountAmountCents = discountAmount
        ? dollarsToCents(strictNumber(discountAmount))
        : null;
      const shippingAmountCents = shippingAmount
        ? dollarsToCents(strictNumber(shippingAmount))
        : null;
      const discountPercentageNum = discountPercentage
        ? strictNumber(discountPercentage)
        : null;

      // Pre-discount line subtotal for adjustment bounds (mirrors create route).
      const preDiscountSubtotal = lineItemsForCalc.reduce(
        (sum: number, item: { quantity: number; unitPrice: number }) =>
          sum + lineSubtotalCents(Number(item.quantity), Number(item.unitPrice)),
        0,
      );
      const adjustmentError = validateAdjustments(
        request,
        {
          discountAmount: discountAmountCents,
          discountPercentage: discountPercentageNum,
          shippingAmount: shippingAmountCents,
        },
        preDiscountSubtotal,
      );
      if (adjustmentError) return adjustmentError;

      // RA-7096 — use the existing single source of truth (lib/invoices/calc.ts).
      const totals = calculateInvoiceTotals({
        lineItems: lineItemsForCalc,
        discountAmount: discountAmountCents,
        discountPercentage: discountPercentageNum,
        shippingAmount: shippingAmountCents,
        defaultGstRatePercent: gstTreatment.ratePercent,
      });
      const subtotal = totals.subtotalExGST;
      const gst = totals.gstAmount;
      const total = totals.totalIncGST;
      if (
        Math.abs(total) > MAX_CENTS ||
        lineItemsForCalc.some(
          ({ quantity, unitPrice }: { quantity: number; unitPrice: number }) =>
            Math.abs(unitPrice) > MAX_CENTS || Math.abs(quantity * unitPrice) > MAX_CENTS,
        )
      ) {
        return totalTooLarge(request);
      }

      // RA-7097 — sequence + create + audit logs in one transaction so a
      // mid-flight failure cannot leave an orphaned sequence number or a
      // variation without custody logs. Mirrors app/api/invoices/route.ts.
      const invoiceDate = await billingToday(userId);
      const year = invoiceDate.getUTCFullYear();
      const dueDate = daysLater(invoiceDate, 30);

      const discountAmountPersisted = discountAmount
        ? dollarsToCents(strictNumber(discountAmount))
        : 0;
      const discountPercentagePersisted = discountPercentage
        ? strictNumber(discountPercentage)
        : null;
      const shippingAmountPersisted = shippingAmount
        ? dollarsToCents(strictNumber(shippingAmount))
        : 0;

      // One number sequence per business, not per staff member.
      const sequenceScope = await invoiceSequenceScope(userId);

      const variation = await prisma.$transaction(async (tx) => {
        const issued = await issueInvoiceNumber(tx, sequenceScope, year);
        const invoiceNumber = `${issued.invoiceNumber}-V`;

        const created = await tx.invoice.create({
          data: {
            invoiceNumber,
            status: "DRAFT",
            invoiceDate,
            dueDate,
            customerName: originalInvoice.customerName,
            customerEmail: originalInvoice.customerEmail,
            customerPhone: originalInvoice.customerPhone,
            customerAddress: originalInvoice.customerAddress,
            customerABN: originalInvoice.customerABN,
            subtotalExGST: subtotal,
            gstAmount: gst,
            totalIncGST: total,
            amountDue: total,
            // RA-8070: without it an NZD invoice's variation is stored as AUD.
            currency,
            discountAmount: discountAmountPersisted,
            discountPercentage: discountPercentagePersisted,
            shippingAmount: shippingAmountPersisted,
            notes:
              notes || `Variation of invoice ${originalInvoice.invoiceNumber}`,
            terms: terms || originalInvoice.terms,
            footer: originalInvoice.footer,
            originalInvoiceId: originalInvoice.id,
            reportId: originalInvoice.reportId,
            estimateId: originalInvoice.estimateId,
            clientId: originalInvoice.clientId,
            templateId: originalInvoice.templateId,
            userId: userId,
            lineItems: {
              create: lineItems.map((item: any, index: number) => {
                // Derive each line from the SAME per-item maths calc.ts uses for
                // the header: cents first, then multiply by quantity. Computing
                // `qty * unitPrice * 100` here instead differs by a cent whenever
                // quantity is fractional (InvoiceLineItem.quantity is Float —
                // hours and m² are normal on a restoration invoice), which would
                // make the header disagree with the sum of its own lines.
                const unitPriceCents = dollarsToCents(Number(item.unitPrice));
                const lineSubtotal = lineSubtotalCents(
                  Number(item.quantity),
                  unitPriceCents,
                );
                const gstRate = lineGstRate(item);
                const lineGst = Math.round(lineSubtotal * (gstRate / 100));

                return {
                  description: item.description,
                  category: item.category || null,
                  quantity: Number(item.quantity),
                  unitPrice: unitPriceCents,
                  subtotal: lineSubtotal,
                  gstRate,
                  gstAmount: lineGst,
                  total: lineSubtotal + lineGst,
                  sortOrder: index,
                };
              }),
            },
          },
          include: {
            lineItems: {
              orderBy: { sortOrder: "asc" },
              select: {
                id: true,
                description: true,
                category: true,
                quantity: true,
                unitPrice: true,
                xeroAccountCode: true,
                subtotal: true,
                gstRate: true,
                gstAmount: true,
                total: true,
                discountAmount: true,
                sortOrder: true,
                invoiceId: true,
                estimateLineItemId: true,
                createdAt: true,
              },
            },
          },
        });

        await tx.invoiceAuditLog.create({
          data: {
            invoiceId: created.id,
            userId: userId,
            action: "variation_created",
            description: `Created variation from invoice ${originalInvoice.invoiceNumber}`,
            metadata: {
              originalInvoiceId: originalInvoice.id,
              originalInvoiceNumber: originalInvoice.invoiceNumber,
            },
          },
        });

        await tx.invoiceAuditLog.create({
          data: {
            invoiceId: originalInvoice.id,
            userId: userId,
            action: "variation_created",
            description: `Variation ${created.invoiceNumber} created`,
            metadata: {
              variationInvoiceId: created.id,
              variationInvoiceNumber: created.invoiceNumber,
            },
          },
        });

        return created;
      });

      return NextResponse.json({ variation }, { status: 201 });
    } catch (error) {
      console.error("Error creating invoice variation:", error);
      return fromException(request, error, { stage: "create-variation" });
    }
  });
}
