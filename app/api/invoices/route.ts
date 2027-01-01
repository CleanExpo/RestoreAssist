import { billingTimeZone, billingToday } from "@/lib/invoices/billing-day";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { getApiSession } from "@/lib/auth/get-api-session";
import { prisma } from "@/lib/prisma";
import {
  MAX_BODY_CACHE_BYTES,
  completeIdempotentSuccessInTransaction,
  getIdempotencyKey,
  withIdempotency,
} from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import {
  MAX_CENTS,
  totalTooLarge,
  validateAdjustments,
} from "@/lib/invoices/validate-adjustments";
import { betweenDays, onBusinessDays } from "@/lib/invoices/written-day";
import { dayIn, startOfDayIn } from "@/lib/locale/zoned-day";
import { OUTSTANDING_STATUSES } from "@/lib/invoice-status";
import { applyInvoiceAdjustments } from "@/lib/invoices/calc";
import {
  InvoiceInputError,
  checkCurrency,
  checkEstimateLines,
  checkDueDate,
  readDay,
  readEmail,
  readId,
  readLines,
  readText,
} from "@/lib/invoices/read-invoice";
import { mergeAdjustments, NO_ADJUSTMENTS } from "@/lib/invoices/merge-adjustments";
import { resolveUserGstTreatment } from "@/lib/gst/resolve-user-gst";
import {
  assertFinancialWriter,
  canLinkRecord,
  resolveInvoiceReach,
} from "@/lib/auth/assert-tenancy";
import { InvoiceStatus } from "@prisma/client";
import {
  enumEqualityOrIn,
  parseEnumList,
} from "@/lib/validation/parse-enum-list";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import { onlyIfStillReadable } from "@/lib/invoices/replayed-invoice";
import { ownRecords } from "@/lib/auth/own-records";
import {
  invoiceSequenceScope,
  issueInvoiceNumber,
  resyncInvoiceSequence,
} from "@/lib/invoices/invoice-number";

export async function GET(request: NextRequest) {
  try {
    const session = await getApiSession(request);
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

    const { searchParams } = new URL(request.url);
    const page = parseInt(searchParams.get("page") || "1");
    const limit = Math.min(parseInt(searchParams.get("limit") || "20"), 100);
    const status = searchParams.get("status");
    const search = searchParams.get("search");
    const from = searchParams.get("from");
    const to = searchParams.get("to");

    // RA-7582 / D-023: reach is the caller's organisation, not the caller.
    // Held in `AND` because the search below assigns `where.OR` outright, which
    // would erase a tenancy clause written directly onto `OR`.
    const reach = await resolveInvoiceReach(session);
    if (!reach.ok) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: reach.reason,
        status: reach.status,
      });
    }
    const where: any = { ...reach.data };
    const timeZone = await billingTimeZone(session.user.id);

    // RA-7567: the credit-note picker sends `SENT,PAID` in one query
    // value. Split and validate so Prisma never sees the joined string
    // as a single InvoiceStatus (that was a 500).
    if (status) {
      const parsed = parseEnumList(status, Object.values(InvoiceStatus));
      if (!parsed.ok) {
        return apiError(request, {
          code: "VALIDATION",
          message: `Invalid status: ${parsed.invalid}`,
          status: 400,
        });
      }
      const { values } = parsed;
      // The list calls an unpaid one overdue from the day after it was due, and
      // what is saved on it may still say sent. One sent is also found as that.
      if (values.includes("OVERDUE")) {
        where.AND = [
          ...[where.AND ?? []].flat(),
          {
            OR: [
              { status: enumEqualityOrIn(values) },
              {
                status: { in: [...OUTSTANDING_STATUSES] },
                amountDue: { gt: 0 },
                dueDate: { lt: startOfDayIn(dayIn(new Date(), timeZone), timeZone) },
              },
            ],
          },
        ];
      } else {
        where.status = enumEqualityOrIn(values);
      }
    }

    if (search) {
      where.OR = [
        { invoiceNumber: { contains: search, mode: "insensitive" } },
        { customerName: { contains: search, mode: "insensitive" } },
        { customerEmail: { contains: search, mode: "insensitive" } },
      ];
    }

    if (from || to) {
      const range = betweenDays(from, to, timeZone);
      if (!range) {
        return apiError(request, {
          code: "VALIDATION",
          message: "from and to must be dates, in that order",
          status: 400,
        });
      }
      where.invoiceDate = range;
    }

    const [invoices, total] = await Promise.all([
      prisma.invoice.findMany({
        where,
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
              allocations: {
                select: {
                  id: true,
                  allocatedAmount: true,
                  paymentId: true,
                  invoiceId: true,
                  createdAt: true,
                },
              },
            },
          },
          _count: {
            select: {
              lineItems: true,
              payments: true,
              creditNotes: true,
            },
          },
          client: {
            select: { id: true, name: true, email: true },
          },
          // The last one, for the list to say when it wasn't confirmed.
          emails: {
            where: { emailType: "SENT" },
            orderBy: { sentAt: "desc" },
            take: 1,
            select: { emailType: true, sentAt: true, resendEmailId: true },
          },
        },
        orderBy: { invoiceDate: "desc" },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.invoice.count({ where }),
    ]);

    return NextResponse.json({
      invoices: invoices.map((invoice) => onBusinessDays(invoice, timeZone)),
      timeZone,
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    return fromException(request, error, { stage: "list" });
  }
}

export async function POST(request: NextRequest) {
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

  // RA-1266: Idempotency-Key guard prevents duplicate invoice creation
  // when a client retries a POST it never saw a response for.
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
      const {
        customerName,
        customerPhone,
        customerAddress,
        customerABN,
        invoiceDate,
        dueDate,
        lineItems,
        notes,
        terms,
        footer,
        discountAmount,
        discountPercentage,
        shippingAmount,
        source: bodySource,
        currency,
      } = body;
      const gstTreatment = await resolveUserGstTreatment(userId);
      const clientId = readId(body.clientId, "clientId");
      const reportId = readId(body.reportId, "reportId");
      const estimateId = readId(body.estimateId, "estimateId");
      const sentEmail = readText(body.customerEmail, "customerEmail");

      // D-021: a linked client, report or estimate is read back through this
      // invoice, so each id must be one the caller can already read.
      for (const [kind, id] of [
        ["client", clientId],
        ["report", reportId],
        ["estimate", estimateId],
      ] as const) {
        if (id && !(await canLinkRecord(session, kind, id))) {
          return apiError(request, {
            code: "NOT_FOUND",
            message: `${kind[0].toUpperCase()}${kind.slice(1)} not found`,
            status: 404,
          });
        }
      }

      for (const [field, value] of Object.entries({
        customerName,
        customerPhone,
        customerAddress,
        customerABN,
        notes,
        terms,
        footer,
      })) {
        readText(value, field);
      }
      if (!customerName?.trim() || !sentEmail?.trim()) {
        throw new InvoiceInputError("Customer name and email are required");
      }
      const customerEmail = readEmail(sentEmail, "customerEmail");
      checkCurrency(currency, gstTreatment.currency);
      // A line's id names one already saved, and a new invoice has none.
      if (Array.isArray(lineItems)) {
        for (const [index, item] of lineItems.entries()) {
          if (item?.id === undefined || item.id === null || item.id === "") continue;
          throw new InvoiceInputError(`Line item ${index + 1}: id is for a line already saved`, {
            [`lineItems.${index}.id`]: "Leave it out of a new invoice",
          });
        }
      }
      const { lines, subtotalExGST, gstAmount } = readLines(
        lineItems,
        gstTreatment,
      );
      const dueOn = readDay(dueDate, "dueDate");
      if (!dueOn) throw new InvoiceInputError("Due date is required");
      const today = await billingToday(userId);
      const invoicedOn = readDay(invoiceDate, "invoiceDate") ?? today;
      checkDueDate(invoicedOn, dueOn);
      await checkEstimateLines(
        prisma,
        lines.map(({ fields }) => fields.estimateLineItemId),
        estimateId,
      );

      // Validate adjustment fields before they touch the computed totals.
      // Unbounded / non-finite discounts or shipping would corrupt the
      // persisted subtotal, GST and total just like a bad line item.
      const sentAdjustments = { discountAmount, discountPercentage, shippingAmount };
      const adjustmentError = validateAdjustments(
        request,
        sentAdjustments,
        subtotalExGST,
      );
      if (adjustmentError) return adjustmentError;

      // One discount, as numbers. What is stored is what the totals used.
      const adjustments = mergeAdjustments(NO_ADJUSTMENTS, sentAdjustments);
      const totals = applyInvoiceAdjustments(
        { subtotalExGST, gstAmount },
        adjustments,
        gstTreatment.ratePercent,
      );
      const { totalIncGST } = totals;
      // A Rounding line can take more off the taxed lines than they come to.
      if (totalIncGST < 0 || totals.gstAmount < 0) {
        throw new InvoiceInputError("An invoice cannot total less than zero");
      }
      if (totalIncGST > MAX_CENTS) return totalTooLarge(request);
      // A page from before this rule could make the same invoice twice.
      if (request.headers.get("Idempotency-Key") === null) {
        return apiError(request, {
          code: "CONFLICT",
          message:
            "This page is out of date, so no invoice was made. Look in your invoices for it, then reload this page and try again if it is not there.",
          status: 409,
        });
      }

      const year = today.getUTCFullYear();

      // One number sequence per business, not per staff member.
      const sequenceScope = await invoiceSequenceScope(userId);

      // The wrapper has already checked what this header says.
      const keyResult = getIdempotencyKey(request);
      const key = keyResult.ok ? keyResult.key : null;

      const runCreate = async () => {
        return prisma.$transaction(async (tx) => {
          const { invoiceNumber } = await issueInvoiceNumber(
            tx,
            sequenceScope,
            year,
          );

          const newInvoice = await (tx.invoice as any).create({
            data: {
              invoiceNumber,
              status: "DRAFT",
              userId,
              estimateId,
              reportId,
              clientId,
              customerName,
              customerEmail,
              customerPhone,
              customerAddress,
              customerABN,
              invoiceDate: invoicedOn,
              dueDate: dueOn,
              ...totals,
              amountDue: totalIncGST,
              currency: gstTreatment.currency,
              discountAmount: adjustments.discountAmount ?? 0,
              discountPercentage: adjustments.discountPercentage,
              shippingAmount: adjustments.shippingAmount ?? 0,
              notes,
              terms,
              footer,
              source:
                typeof bodySource === "string" && bodySource.trim()
                  ? String(bodySource).slice(0, 80)
                  : estimateId
                    ? "estimate"
                    : "manual",
              lineItems: {
                create: lines.map(({ fields }) => fields),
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

          // Create audit log
          await tx.invoiceAuditLog.create({
            data: {
              invoiceId: newInvoice.id,
              userId,
              action: "created",
              description: `Invoice ${invoiceNumber} created`,
            },
          });

          // Saved with the invoice, so a retry after a lost answer gets this
          // one back, even if the server stopped before it could answer.
          if (key) {
            const answer = JSON.stringify({ invoice: newInvoice });
            const kept = await completeIdempotentSuccessInTransaction({
              tx,
              scope: userId,
              key,
              method: "POST",
              path: request.nextUrl.pathname,
              rawBody,
              responseBody:
                answer.length > MAX_BODY_CACHE_BYTES
                  ? JSON.stringify({ invoice: { id: newInvoice.id, invoiceNumber } })
                  : answer,
              responseStatus: 201,
            });
            if (!kept) throw new Error("Another request holds this invoice's key");
          }

          return newInvoice;
        });
      };

      let invoice;
      try {
        invoice = await runCreate();
      } catch (firstError: any) {
        if (firstError?.code === "P2002") {
          // Sync the business's sequence in case it was behind (e.g. imported invoices)
          await resyncInvoiceSequence(sequenceScope, year);
          try {
            invoice = await runCreate();
          } catch (secondError) {
            return fromException(request, secondError, {
              stage: "create-retry-p2002",
            });
          }
        } else {
          throw firstError;
        }
      }

      return NextResponse.json(
        { invoice },
        {
          status: 201,
          headers: key
            ? { "X-RestoreAssist-Idempotency-Completed-In-Transaction": "true" }
            : {},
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
      return fromException(request, error, { stage: "create" });
    }
  }, { successCompletedInHandler: "when-marked" });

  return onlyIfStillReadable(request, response, userId, "invoice");
}
