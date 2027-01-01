import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { Prisma } from "@prisma/client";
import { applyInvoiceAdjustments, dollarsToCents } from "@/lib/invoices/calc";
import { mergeAdjustments, NO_ADJUSTMENTS } from "@/lib/invoices/merge-adjustments";
import { InvoiceInputError, readDate, readLines, readText } from "@/lib/invoices/read-invoice";
import { placeOf, readPlace } from "@/lib/invoices/page-place";
import { onlyIfStillReadable } from "@/lib/invoices/replayed-invoice";
import { onBusinessDays } from "@/lib/invoices/written-day";
import { dayIn } from "@/lib/locale/zoned-day";
import { getGstTreatmentForCurrency } from "@/lib/gst-rules";
import { inheritGstRate } from "@/lib/invoices/inherit-gst-rate";
import { MAX_CENTS, totalTooLarge, validateAdjustments } from "@/lib/invoices/validate-adjustments";
import { strictNumber } from "@/lib/invoices/strict-number";
import {
  completeIdempotentSuccessInTransaction,
  getIdempotencyKey,
  MAX_BODY_CACHE_BYTES,
  withIdempotency,
} from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import { assertFinancialWriter } from "@/lib/auth/assert-tenancy";
import { ownRecords } from "@/lib/auth/own-records";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import {
  invoiceSequenceScope,
  issueInvoiceNumber,
  resyncInvoiceSequence,
} from "@/lib/invoices/invoice-number";
import { billingTimeZone, billingToday, daysLater } from "@/lib/invoices/billing-day";

const VARIATIONS_A_PAGE = 200;

/** Rolls back: the original isn't what the person saw when they typed this. */
class OriginalChangedError extends Error {}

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

    // If this invoice is itself a variation, answer for its original, with
    // every variation of that one.
    const records = await ownRecords(session.user.id);
    const original = invoice.originalInvoiceId
      ? await prisma.invoice.findUnique({
          where: { id: invoice.originalInvoiceId, ...records },
          include: variationsInclude,
        })
      : invoice;
    // The same refusal POST gives: never show an original held elsewhere.
    if (!original) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Invoice not found",
        status: 404,
      });
    }

    // The next page starts after the last one given, whatever was made since.
    const after = request.nextUrl.searchParams.get("after");
    const last = after === null ? null : readPlace(after);
    if (after !== null && !last) {
      return apiError(request, {
        code: "VALIDATION",
        message: "after must come from the page before",
        status: 400,
      });
    }
    const found = await prisma.invoice.findMany({
      where: {
        originalInvoiceId: original.id,
        ...records,
        ...(last && {
          AND: [
            {
              OR: [
                { createdAt: { gt: last.at } },
                { createdAt: last.at, id: { gt: last.id } },
              ],
            },
          ],
        }),
      },
      include: variationsInclude,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: VARIATIONS_A_PAGE + 1,
    });
    const page = found.slice(0, VARIATIONS_A_PAGE);
    const end = page.at(-1);

    const timeZone = await billingTimeZone(session.user.id);
    return NextResponse.json({
      original: onBusinessDays(original, timeZone),
      variations: page.map((variation) => onBusinessDays(variation, timeZone)),
      next: end && found.length > VARIATIONS_A_PAGE ? placeOf(end.createdAt, end.id) : null,
      today: dayIn(new Date(), timeZone),
      timeZone,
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
  const response = await withIdempotency(request, userId, async (rawBody) => {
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
      const { lineItems, discountAmount, discountPercentage, shippingAmount } = body;
      if (!Array.isArray(lineItems) || lineItems.length === 0) {
        throw new InvoiceInputError("At least one line item is required");
      }
      const notes = readText(body.notes, "notes");
      const terms = readText(body.terms, "terms");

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
      // Priced in dollars here, and read by the rules every invoice is read by.
      const { lines, subtotalExGST, gstAmount } = readLines(
        lineItems.map((item) =>
          item && typeof item === "object" && !Array.isArray(item)
            ? { ...item, id: null, estimateLineItemId: null, unitPrice: dollarsToCents(strictNumber(item.unitPrice)) }
            : item,
        ),
        gstTreatment,
        { isVariation: true, unnamedRate: inheritedGstRate },
      );
      const inCents = (dollars: unknown) =>
        dollars === undefined || dollars === null || dollars === ""
          ? null
          : dollarsToCents(strictNumber(dollars));
      const sentAdjustments = {
        discountAmount: inCents(discountAmount),
        discountPercentage,
        shippingAmount: inCents(shippingAmount),
      };
      const adjustmentError = validateAdjustments(request, sentAdjustments, subtotalExGST);
      if (adjustmentError) return adjustmentError;

      // One discount, as numbers. What is stored is what the totals used.
      const adjustments = mergeAdjustments(NO_ADJUSTMENTS, sentAdjustments);
      const totals = applyInvoiceAdjustments(
        { subtotalExGST, gstAmount },
        adjustments,
        gstTreatment.ratePercent,
      );
      if (Math.abs(totals.totalIncGST) > MAX_CENTS) return totalTooLarge(request);

      // A page from before these rules could make the same variation twice, or
      // make one of an invoice that has changed since.
      const keyResult = getIdempotencyKey(request);
      const key = keyResult.ok ? keyResult.key : null;
      if (key === null || body.expectedUpdatedAt === undefined) {
        return apiError(request, {
          code: "CONFLICT",
          message:
            "This page is out of date, so no variation was made. Look in this invoice's variations for it, then reload this page and try again if it is not there.",
          status: 409,
        });
      }
      const openedAt = readDate(body.expectedUpdatedAt, "expectedUpdatedAt");
      if (originalInvoice.updatedAt.getTime() !== openedAt?.getTime()) {
        throw new OriginalChangedError();
      }

      // RA-7097 — sequence + create + audit logs in one transaction so a
      // mid-flight failure cannot leave an orphaned sequence number or a
      // variation without custody logs. Mirrors app/api/invoices/route.ts.
      const invoiceDate = await billingToday(userId);
      const year = invoiceDate.getUTCFullYear();
      const dueDate = daysLater(invoiceDate, 30);

      // One number sequence per business, not per staff member.
      const sequenceScope = await invoiceSequenceScope(userId);

      const makeVariation = () => prisma.$transaction(async (tx) => {
        // Who it is for and how it is taxed come from the original, so nobody
        // may change that while this one is being made from it.
        await tx.$queryRaw(
          Prisma.sql`SELECT "id" FROM "Invoice" WHERE "id" = ${originalInvoice.id} FOR SHARE`,
        );
        const now = await tx.invoice.findUnique({
          where: { id: originalInvoice.id },
          select: { updatedAt: true },
        });
        if (now?.updatedAt.getTime() !== originalInvoice.updatedAt.getTime()) {
          throw new OriginalChangedError();
        }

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
            ...totals,
            amountDue: totals.totalIncGST,
            // RA-8070: without it an NZD invoice's variation is stored as AUD.
            currency,
            discountAmount: adjustments.discountAmount ?? 0,
            discountPercentage: adjustments.discountPercentage,
            shippingAmount: adjustments.shippingAmount ?? 0,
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
              create: lines.map(({ fields }) => ({ ...fields, category: fields.category || null })),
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

        // Kept with the variation, so a retry after a lost answer gets this one
        // back, however long the first answer was in coming.
        const answer = JSON.stringify({ variation: created });
        const kept = await completeIdempotentSuccessInTransaction({
          tx,
          scope: userId,
          key,
          method: "POST",
          path: request.nextUrl.pathname,
          rawBody,
          responseBody:
            answer.length > MAX_BODY_CACHE_BYTES
              ? JSON.stringify({ variation: { id: created.id, invoiceNumber } })
              : answer,
          responseStatus: 201,
        });
        if (!kept) throw new Error("Another request holds this variation's key");

        return created;
      });

      let variation;
      try {
        variation = await makeVariation();
      } catch (error) {
        if ((error as { code?: string } | null)?.code !== "P2002") throw error;
        // The sequence can be behind the numbers in use, as after an import.
        await resyncInvoiceSequence(sequenceScope, year);
        variation = await makeVariation();
      }

      return NextResponse.json(
        { variation },
        {
          status: 201,
          headers: { "X-RestoreAssist-Idempotency-Completed-In-Transaction": "true" },
        },
      );
    } catch (error) {
      if (error instanceof InvoiceInputError) {
        return apiError(request, {
          code: "VALIDATION",
          message: error.message,
          status: 400,
          fields: error.fields,
        });
      }
      if (error instanceof OriginalChangedError) {
        return apiError(request, {
          code: "PRECONDITION_FAILED",
          message:
            "The original invoice was changed after you opened this page, so no variation was made. Check it, then save again.",
          status: 412,
        });
      }
      console.error("Error creating invoice variation:", error);
      return fromException(request, error, { stage: "create-variation" });
    }
  }, { successCompletedInHandler: "when-marked" });
  return onlyIfStillReadable(request, response, userId, "variation");
}
