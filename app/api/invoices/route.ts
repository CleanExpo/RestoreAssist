import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { getApiSession } from "@/lib/auth/get-api-session";
import { prisma } from "@/lib/prisma";
import { withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import { validateAdjustments } from "@/lib/invoices/validate-adjustments";
import { lineSubtotalCents } from "@/lib/invoices/calc";
import { resolveUserGstTreatment } from "@/lib/gst/resolve-user-gst";
import { resolveLineGstRatePercent } from "@/lib/gst-rules";
import {
  assertFinancialWriter,
  canLinkRecord,
  resolveInvoiceReach,
} from "@/lib/auth/assert-tenancy";
import { InvoiceStatus } from "@prisma/client";
import { overdueInvoiceWhere } from "@/lib/invoice-status";
import {
  enumEqualityOrIn,
  parseEnumList,
} from "@/lib/validation/parse-enum-list";
import { assertMoneyViewer } from "@/lib/auth/redact-money";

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
      // CRM audit fix 4: nothing writes the stored OVERDUE status, so asking
      // for it alone returned nothing. Overdue is derived from the due date.
      if (parsed.values.includes(InvoiceStatus.OVERDUE)) {
        const others = parsed.values.filter((v) => v !== InvoiceStatus.OVERDUE);
        const anyOf: object[] = [overdueInvoiceWhere()];
        if (others.length > 0) anyOf.push({ status: enumEqualityOrIn(others) });
        where.AND = [...(where.AND ?? []), { OR: anyOf }];
      } else {
        where.status = enumEqualityOrIn(parsed.values);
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
      where.invoiceDate = {};
      if (from) where.invoiceDate.gte = new Date(from);
      if (to) where.invoiceDate.lte = new Date(to);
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
        },
        orderBy: { invoiceDate: "desc" },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.invoice.count({ where }),
    ]);

    return NextResponse.json({
      invoices,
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
      const {
        estimateId,
        reportId,
        clientId,
        contactId,
        companyId,
        customerName,
        customerEmail,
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
      } = body;
      const gstTreatment = await resolveUserGstTreatment(userId);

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

      // Validate required fields
      if (!customerName || !customerEmail) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Customer name and email are required",
          status: 400,
        });
      }

      if (!lineItems || lineItems.length === 0) {
        return apiError(request, {
          code: "VALIDATION",
          message: "At least one line item is required",
          status: 400,
        });
      }

      if (!dueDate) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Due date is required",
          status: 400,
        });
      }

      // Calculate financials
      let subtotalExGST = 0;
      let gstAmount = 0;

      // Validate numeric line-item fields BEFORE computing totals. A
      // non-numeric / missing value (e.g. quantity: "abc") would otherwise
      // produce NaN via parseFloat/parseInt and silently corrupt subtotal,
      // gstAmount, totalIncGST and amountDue when persisted. Mirrors the
      // Number.isFinite guard already used in the PUT route.
      for (let index = 0; index < lineItems.length; index++) {
        const item = lineItems[index];
        const quantity = parseFloat(item.quantity);
        const unitPrice = parseInt(item.unitPrice);
        const requestedGstRate =
          item.gstRate === null || item.gstRate === undefined || item.gstRate === ""
            ? gstTreatment.ratePercent
            : Number(item.gstRate);

        if (!Number.isFinite(quantity) || quantity < 0) {
          return apiError(request, {
            code: "VALIDATION",
            message: `Line item ${index + 1} has an invalid quantity — must be a non-negative number`,
            status: 400,
            fields: { [`lineItems.${index}.quantity`]: "Must be a non-negative number" },
          });
        }
        if (!Number.isFinite(unitPrice) || unitPrice < 0) {
          return apiError(request, {
            code: "VALIDATION",
            message: `Line item ${index + 1} has an invalid unit price — must be a non-negative number`,
            status: 400,
            fields: { [`lineItems.${index}.unitPrice`]: "Must be a non-negative number" },
          });
        }
        if (!Number.isFinite(requestedGstRate) || requestedGstRate < 0) {
          return apiError(request, {
            code: "VALIDATION",
            message: `Line item ${index + 1} has an invalid GST rate — must be a non-negative number`,
            status: 400,
            fields: { [`lineItems.${index}.gstRate`]: "Must be a non-negative number" },
          });
        }
      }

      const processedLineItems = lineItems.map((item: any, index: number) => {
        const quantity = parseFloat(item.quantity);
        const unitPrice = Math.round(parseFloat(item.unitPrice));
        const subtotal = lineSubtotalCents(quantity, unitPrice);
        const gstRate = resolveLineGstRatePercent(item.gstRate, gstTreatment);
        const itemGst = Math.round(subtotal * (gstRate / 100));
        const total = subtotal + itemGst;

        subtotalExGST += subtotal;
        gstAmount += itemGst;

        return {
          description: item.description,
          category: item.category,
          quantity,
          unitPrice,
          subtotal,
          gstRate,
          gstAmount: itemGst,
          total,
          sortOrder: index,
          estimateLineItemId: item.estimateLineItemId,
        };
      });

      // Validate adjustment fields before they touch the computed totals.
      // Unbounded / non-finite discounts or shipping would corrupt the
      // persisted subtotal, GST and total just like a bad line item.
      const adjustmentError = validateAdjustments(
        request,
        { discountAmount, discountPercentage, shippingAmount },
        subtotalExGST,
      );
      if (adjustmentError) return adjustmentError;

      // Apply discounts. Scale the already per-item-weighted GST total
      // proportionally to the discounted base instead of recomputing it at a
      // flat 10% — a flat recompute silently overrides mixed per-item gstRate
      // (e.g. GST-free 0% or 15% lines), producing a wrong GST figure on the
      // tax invoice the moment any discount is applied. For an all-10% invoice
      // this yields the identical result; for mixed rates it stays correct.
      const preDiscountSubtotal = subtotalExGST;
      if (discountAmount) {
        subtotalExGST -= discountAmount;
        gstAmount =
          preDiscountSubtotal > 0
            ? Math.round(gstAmount * (subtotalExGST / preDiscountSubtotal))
            : 0;
      } else if (discountPercentage) {
        const discount = Math.round(subtotalExGST * (discountPercentage / 100));
        subtotalExGST -= discount;
        gstAmount =
          preDiscountSubtotal > 0
            ? Math.round(gstAmount * (subtotalExGST / preDiscountSubtotal))
            : 0;
      }

      // Add shipping
      if (shippingAmount) {
        subtotalExGST += shippingAmount;
        gstAmount += Math.round(shippingAmount * gstTreatment.rate);
      }

      const totalIncGST = subtotalExGST + gstAmount;
      const year = new Date().getFullYear();

      const runCreate = async () => {
        return prisma.$transaction(async (tx) => {
          const sequence = await tx.invoiceSequence.upsert({
            where: {
              userId_year: {
                userId,
                year,
              },
            },
            update: {
              lastNumber: { increment: 1 },
            },
            create: {
              userId,
              year,
              prefix: "RA",
              lastNumber: 1,
            },
          });
          const invoiceNumber = `${sequence.prefix}-${year}-${String(sequence.lastNumber).padStart(4, "0")}`;

          const newInvoice = await (tx.invoice as any).create({
            data: {
              invoiceNumber,
              status: "DRAFT",
              userId,
              estimateId,
              reportId,
              clientId,
              contactId,
              companyId,
              customerName,
              customerEmail,
              customerPhone,
              customerAddress,
              customerABN,
              invoiceDate: invoiceDate ? new Date(invoiceDate) : new Date(),
              dueDate: new Date(dueDate),
              subtotalExGST,
              gstAmount,
              totalIncGST,
              amountDue: totalIncGST,
              currency: gstTreatment.currency,
              discountAmount: discountAmount || 0,
              discountPercentage,
              shippingAmount: shippingAmount || 0,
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
                create: processedLineItems,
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

          return newInvoice;
        });
      };

      let invoice;
      try {
        invoice = await runCreate();
      } catch (firstError: any) {
        if (firstError?.code === "P2002") {
          // Sync sequence in case it was behind (e.g. existing invoices from import)
          const prefix = "RA";
          const latestInvoice = await prisma.invoice.findFirst({
            where: {
              userId,
              invoiceNumber: { startsWith: `${prefix}-${year}-` },
            },
            select: { invoiceNumber: true },
            orderBy: { invoiceNumber: "desc" },
          });
          const latestNumber = latestInvoice
            ? parseInt(
                latestInvoice.invoiceNumber.replace(`${prefix}-${year}-`, ""),
                10,
              )
            : 0;
          const maxNum = Number.isNaN(latestNumber) ? 0 : latestNumber;
          await prisma.invoiceSequence.upsert({
            where: {
              userId_year: { userId, year },
            },
            update: { lastNumber: maxNum },
            create: {
              userId,
              year,
              prefix: "RA",
              lastNumber: maxNum,
            },
          });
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

      return NextResponse.json({ invoice }, { status: 201 });
    } catch (error) {
      return fromException(request, error, { stage: "create" });
    }
  });
}
