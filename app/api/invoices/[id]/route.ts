import { Prisma } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { withAppliedCredit } from "@/lib/invoices/credit-evidence";
import { ownRecords } from "@/lib/auth/own-records";
import { isDraft, isCancelled } from "@/lib/invoice-status";
import { closeStaleCheckouts } from "@/lib/invoices/checkout-session";
import {
  InvoiceNotMutableError,
  lockInvoiceForMutation,
} from "@/lib/invoices/lock-invoice-for-mutation";
import { recordMutationAudit } from "@/lib/audit-log";
import { apiError, fromException } from "@/lib/api-errors";
import {
  MAX_CENTS,
  totalTooLarge,
  validateAdjustments,
} from "@/lib/invoices/validate-adjustments";
import {
  applyInvoiceAdjustments,
  gstCents,
  lineSubtotalCents,
} from "@/lib/invoices/calc";
import { mergeAdjustments } from "@/lib/invoices/merge-adjustments";
import { getInvoiceOnlinePayment } from "@/lib/invoices/online-payment-availability";
import { ROUNDING_LINE_CATEGORY } from "@/lib/invoices/rounding-line";
import {
  getGstTreatmentForCurrency,
  resolveLineGstRatePercent,
} from "@/lib/gst-rules";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import { canLinkRecord } from "@/lib/auth/assert-tenancy";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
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

    // The credit is read at the same moment as the invoice, so a payment or
    // credit saved between the two cannot make the figures disagree.
    const mine = await ownRecords(session.user.id);
    const invoice = await prisma.$transaction(async (tx) => {
      const found = await tx.invoice.findUnique({
        where: { id, ...mine },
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
            orderBy: { paymentDate: "desc" },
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
          paymentAllocations: {
            select: {
              id: true,
              allocatedAmount: true,
              paymentId: true,
              invoiceId: true,
              createdAt: true,
            },
          },
          creditNotes: {
            orderBy: { createdAt: "desc" },
            select: {
              id: true,
              creditNoteNumber: true,
              status: true,
              creditDate: true,
              appliedDate: true,
              subtotalExGST: true,
              gstAmount: true,
              totalIncGST: true,
              reason: true,
              reasonNotes: true,
              refundMethod: true,
              refundReference: true,
              refundedAt: true,
              invoiceId: true,
              userId: true,
              pdfUrl: true,
              pdfGeneratedAt: true,
              createdAt: true,
              updatedAt: true,
              lineItems: {
                orderBy: { sortOrder: "asc" },
                select: {
                  id: true,
                  description: true,
                  quantity: true,
                  unitPrice: true,
                  subtotal: true,
                  gstRate: true,
                  gstAmount: true,
                  total: true,
                  sortOrder: true,
                  creditNoteId: true,
                  createdAt: true,
                },
              },
            },
          },
          auditLogs: {
            orderBy: { createdAt: "desc" },
            select: {
              id: true,
              action: true,
              description: true,
              metadata: true,
              userId: true,
              invoiceId: true,
              createdAt: true,
              user: {
                select: { id: true, name: true, email: true },
              },
            },
          },
          emails: {
            orderBy: { sentAt: "desc" },
            select: {
              id: true,
              emailType: true,
              recipientEmail: true,
              subject: true,
              sentAt: true,
              deliveredAt: true,
              openedAt: true,
              clickedAt: true,
              bouncedAt: true,
              resendEmailId: true,
              invoiceId: true,
            },
          },
          reminders: {
            orderBy: { scheduledFor: "desc" },
            select: {
              id: true,
              reminderType: true,
              scheduledFor: true,
              sentAt: true,
              status: true,
              invoiceId: true,
              createdAt: true,
            },
          },
          client: {
            select: { id: true, name: true, email: true, phone: true },
          },
          report: {
            select: { id: true, title: true, clientName: true },
          },
          estimate: {
            select: { id: true, totalIncGST: true },
          },
        },
      });
      return found && withAppliedCredit(tx, found);
    }, { isolationLevel: "RepeatableRead" });

    if (!invoice) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Invoice not found",
        status: 404,
      });
    }

    // P1-MNY-01: the page is a client component and cannot read the server
    // flag or the firm's Stripe state; it shows Pay Online only when this is
    // available. The connected account id is deliberately not sent.
    const online = await getInvoiceOnlinePayment(invoice);
    const onlinePayment = online.available
      ? { available: true as const }
      : { available: false as const, reason: online.reason };

    return NextResponse.json({
      invoice: { ...invoice, onlinePayment },
    });
  } catch (error: any) {
    return fromException(request, error, { stage: "invoice-get" });
  }
}

function invoiceNotMutableResponse(
  request: NextRequest,
  error: InvoiceNotMutableError,
) {
  if (error.status === null) {
    return apiError(request, {
      code: "NOT_FOUND",
      message: "Invoice not found",
      status: 404,
    });
  }
  return apiError(request, {
    code: "CONFLICT",
    message:
      error.mutation === "edit"
        ? "Only draft invoices can be edited"
        : "Only draft or cancelled invoices can be deleted",
    status: 409,
  });
}

/** Rolls the edit back and carries the answer out of the transaction. */
class AdjustmentsRefusedError extends Error {
  constructor(readonly response: NextResponse) {
    super("Invoice adjustments refused");
  }
}

/** Rolls the edit back: someone saved the invoice after this editor opened it. */
class ChangedSinceOpenedError extends Error {}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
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

    // Check if invoice exists and belongs to user
    const existing = await prisma.invoice.findUnique({
      where: {
        id,
        ...(await ownRecords(session.user.id)),
      },
    });

    if (!existing) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Invoice not found",
        status: 404,
      });
    }

    // Only allow updates to DRAFT invoices
    if (!isDraft(existing.status)) {
      return apiError(request, {
        code: "CONFLICT",
        message: "Only draft invoices can be edited",
        status: 409,
      });
    }
    const gstTreatment = getGstTreatmentForCurrency(existing.currency);

    const body: any = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Invalid JSON body",
        status: 400,
      });
    }
    const {
      clientId,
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
      expectedUpdatedAt,
    } = body;

    // The caller must say which version it is changing: a page opened before
    // this rule would undo a newer save.
    if (expectedUpdatedAt === undefined) {
      return apiError(request, {
        code: "CONFLICT",
        message:
          "This page is out of date, so nothing was saved. Reload it, then make your change again.",
        status: 409,
      });
    }

    // D-021: a linked client is read back through this invoice.
    if (
      clientId &&
      clientId !== existing.clientId &&
      !(await canLinkRecord(session, "client", clientId))
    ) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Client not found",
        status: 404,
      });
    }

    // The editor sends every field, so saving over a newer version would undo
    // it. Only the version it opened is replaced.
    const openedAt = new Date(expectedUpdatedAt);
    if (Number.isNaN(openedAt.getTime())) {
      return apiError(request, {
        code: "VALIDATION",
        message: "expectedUpdatedAt must be a date",
        status: 400,
      });
    }
    /** Call under the row lock. */
    const refuseIfChanged = async (tx: Prisma.TransactionClient) => {
      const saved = await tx.invoice.findUniqueOrThrow({
        where: { id },
        select: { updatedAt: true },
      });
      if (saved.updatedAt.getTime() !== openedAt.getTime()) {
        throw new ChangedSinceOpenedError();
      }
    };

    // If line items are provided, recalculate financials
    const updateData: any = {
      clientId,
      customerName,
      customerEmail,
      customerPhone,
      customerAddress,
      // The former client's ABN must not stay on another client's invoice.
      customerABN:
        customerABN === undefined && clientId && clientId !== existing.clientId
          ? null
          : customerABN,
      invoiceDate: invoiceDate ? new Date(invoiceDate) : undefined,
      dueDate: dueDate ? new Date(dueDate) : undefined,
      notes,
      terms,
      footer,
      // A link made for the former customer must not open this one's invoice.
      ...((customerEmail !== undefined && customerEmail !== existing.customerEmail) ||
      (clientId !== undefined && clientId !== existing.clientId)
        ? { publicToken: null, publicTokenExpiresAt: null }
        : {}),
    };

    // Discount and shipping are settled under the row lock, from the saved
    // values plus what was sent, so what is stored is what the totals used.
    const adjustmentsSent =
      discountAmount !== undefined ||
      discountPercentage !== undefined ||
      shippingAmount !== undefined;
    const settleTotals = async (
      tx: Prisma.TransactionClient,
      lines: { subtotalExGST: number; gstAmount: number },
    ) => {
      const saved = await tx.invoice.findUniqueOrThrow({
        where: { id },
        select: {
          discountAmount: true,
          discountPercentage: true,
          shippingAmount: true,
        },
      });
      const adjustments = mergeAdjustments(saved, {
        discountAmount,
        discountPercentage,
        shippingAmount,
      });
      const refused = validateAdjustments(
        request,
        adjustments,
        lines.subtotalExGST,
      );
      if (refused) throw new AdjustmentsRefusedError(refused);
      const totals = applyInvoiceAdjustments(
        lines,
        adjustments,
        gstTreatment.ratePercent,
      );
      // A Rounding line can take more off the taxed lines than they come to.
      if (totals.totalIncGST < 0 || totals.gstAmount < 0) {
        throw new AdjustmentsRefusedError(
          apiError(request, {
            code: "VALIDATION",
            message: "An invoice cannot total less than zero",
            status: 400,
          }),
        );
      }
      if (totals.totalIncGST > MAX_CENTS) {
        throw new AdjustmentsRefusedError(totalTooLarge(request));
      }
      return {
        ...adjustments,
        ...totals,
        amountDue: totals.totalIncGST,
        currency: gstTreatment.currency,
      };
    };

    if (lineItems && lineItems.length > 0) {
      let subtotalExGST = 0;
      let gstAmount = 0;

      if (
        !Array.isArray(lineItems) ||
        !lineItems.every((item) => item !== null && typeof item === "object")
      ) {
        return apiError(request, {
          code: "VALIDATION",
          message: "lineItems must be a list of lines",
          status: 400,
        });
      }

      const sentIds = lineItems.flatMap((item: { id?: unknown }) =>
        typeof item.id === "string" ? [item.id] : [],
      );
      if (new Set(sentIds).size !== sentIds.length) {
        return apiError(request, {
          code: "VALIDATION",
          message: "The same line was sent twice",
          status: 400,
        });
      }

      // Validate numeric line-item fields BEFORE computing totals. A
      // non-numeric / missing value (e.g. quantity: "abc") would otherwise
      // produce NaN via parseFloat/parseInt and silently corrupt subtotal,
      // gstAmount, totalIncGST and amountDue when persisted. Mirrors the
      // Number.isFinite guard already used elsewhere in this file.
      for (let index = 0; index < lineItems.length; index++) {
        const item = lineItems[index];
        const quantity = parseFloat(item.quantity);
        const unitPrice = Math.round(parseFloat(item.unitPrice));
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
        // RA-7650: only the Rounding line of a generated invoice may be negative.
        if (
          !Number.isFinite(unitPrice) ||
          (unitPrice < 0 && item.category !== ROUNDING_LINE_CATEGORY)
        ) {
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
        const itemGst = gstCents(subtotal, gstRate);
        const total = subtotal + itemGst;

        subtotalExGST += subtotal;
        gstAmount += itemGst;

        return {
          id: typeof item.id === "string" ? item.id : null,
          fields: {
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
          },
        };
      });

      // RA-7650: a negative Rounding line may never take the invoice below zero.
      if (subtotalExGST < 0) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Line items cannot total less than zero",
          status: 400,
        });
      }

      // Refuse a bad discount or shipping before opening the transaction. The
      // same check runs again below on the values that will be saved.
      const adjustmentError = validateAdjustments(
        request,
        { discountAmount, discountPercentage, shippingAmount },
        subtotalExGST,
      );
      if (adjustmentError) return adjustmentError;

      // Update invoice with line items in transaction
      const invoice = await prisma.$transaction(async (tx) => {
        // D-025: lock the invoice row first. Without it, two concurrent edits
        // each delete only the lines they can see, both inserts survive, and
        // the stored totals match just one of them.
        // RA-8273: and re-check DRAFT under that lock. The check near the top
        // of this handler read the status before the lock was granted.
        await lockInvoiceForMutation(tx, {
          id,
          userId: session.user.id,
          mutation: "edit",
        });
        await refuseIfChanged(tx);

        const totals = await settleTotals(tx, { subtotalExGST, gstAmount });

        // A line already on the invoice is changed in place, so what the form
        // does not show stays with it: the estimate line it came from, its
        // account code, unit and tax type.
        const savedRates = new Map(
          (
            await tx.invoiceLineItem.findMany({
              where: { invoiceId: id },
              select: { id: true, gstRate: true },
            })
          ).map((line) => [line.id, line.gstRate]),
        );
        const update: Prisma.InvoiceLineItemUpdateWithWhereUniqueWithoutInvoiceInput[] =
          [];
        const create: Prisma.InvoiceLineItemCreateWithoutInvoiceInput[] = [];
        for (const line of processedLineItems) {
          const savedRate = savedRates.get(line.id ?? "");
          if (line.id === null || savedRate === undefined) {
            create.push(line.fields);
            continue;
          }
          savedRates.delete(line.id);
          update.push({
            where: { id: line.id },
            data: {
              ...line.fields,
              // The tax type names the rate, so it changes when the rate does.
              ...(savedRate === line.fields.gstRate
                ? {}
                : {
                    taxType:
                      line.fields.gstRate === 0
                        ? "EXEMPTOUTPUT"
                        : gstTreatment.xeroTaxType,
                  }),
            },
          });
        }

        // Update the invoice, and add or remove lines
        const updated = await tx.invoice.update({
          where: { id, ...(await ownRecords(session.user.id)) },
          data: {
            ...updateData,
            ...totals,
            lineItems: {
              deleteMany: { id: { in: [...savedRates.keys()] } },
              update,
              create,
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
            invoiceId: id,
            userId: session.user.id,
            action: "updated",
            description: `Invoice ${existing.invoiceNumber} updated`,
          },
        });

        return updated;
      });
      await closeStaleCheckouts(id);

      await recordMutationAudit({
        resource: "invoice",
        resourceId: id,
        verb: "UPDATE",
        action: "invoice.update",
        actorUserId: session.user.id,
        metadata: {
          invoiceNumber: existing.invoiceNumber,
          linesReplaced: true,
          lineCount: lineItems.length,
        },
        request,
      });
      return NextResponse.json({ invoice });
    } else {
      // The lines stay as they are. A discount or shipping change still moves
      // the totals, which the ledger exports and the customer's invoice use.
      const invoice = await prisma.$transaction(async (tx) => {
        await lockInvoiceForMutation(tx, {
          id,
          userId: session.user.id,
          mutation: "edit",
        });
        await refuseIfChanged(tx);
        let totals = {};
        if (adjustmentsSent) {
          const lines = await tx.invoiceLineItem.aggregate({
            where: { invoiceId: id },
            _sum: { subtotal: true, gstAmount: true },
          });
          totals = await settleTotals(tx, {
            subtotalExGST: lines._sum.subtotal ?? 0,
            gstAmount: lines._sum.gstAmount ?? 0,
          });
        }
        const updated = await tx.invoice.update({
          where: { id, ...(await ownRecords(session.user.id)) },
          data: { ...updateData, ...totals },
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
            invoiceId: id,
            userId: session.user.id,
            action: "updated",
            description: `Invoice ${existing.invoiceNumber} updated`,
          },
        });

        return updated;
      });
      await closeStaleCheckouts(id);

      await recordMutationAudit({
        resource: "invoice",
        resourceId: id,
        verb: "UPDATE",
        action: "invoice.update",
        actorUserId: session.user.id,
        metadata: {
          invoiceNumber: existing.invoiceNumber,
          linesReplaced: false,
        },
        request,
      });
      return NextResponse.json({ invoice });
    }
  } catch (error: any) {
    if (error instanceof AdjustmentsRefusedError) return error.response;
    if (error instanceof ChangedSinceOpenedError) {
      return apiError(request, {
        code: "CONFLICT",
        message:
          "This invoice was changed after you opened it, so nothing was saved. Open it again to see the latest version, then make your change.",
        status: 409,
      });
    }
    if (error instanceof InvoiceNotMutableError) {
      return invoiceNotMutableResponse(request, error);
    }
    return fromException(request, error, { stage: "invoice-put" });
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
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

    // Check if invoice exists and belongs to user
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

    // Only allow deletion of DRAFT or CANCELLED invoices
    if (!isDraft(invoice.status) && !isCancelled(invoice.status)) {
      return apiError(request, {
        code: "CONFLICT",
        message: "Only draft or cancelled invoices can be deleted",
        status: 409,
      });
    }

    // First, while the rows naming its payment pages still exist.
    await closeStaleCheckouts(id);

    // Delete invoice (cascade will handle related records). RA-8273: the
    // status is re-checked under the row lock; the read above is only an early
    // answer and can be stale by the time the delete runs.
    await prisma.$transaction(async (tx) => {
      await lockInvoiceForMutation(tx, {
        id,
        userId: session.user.id,
        mutation: "delete",
      });
      await tx.invoice.delete({ where: { id, ...(await ownRecords(session.user.id)) } });
    });

    await recordMutationAudit({
      resource: "invoice",
      resourceId: id,
      verb: "DELETE",
      action: "invoice.delete",
      actorUserId: session.user.id,
      metadata: {
        invoiceNumber: invoice.invoiceNumber,
        status: invoice.status,
      },
      request,
    });

    return NextResponse.json({
      success: true,
      message: "Invoice deleted successfully",
    });
  } catch (error: any) {
    if (error instanceof InvoiceNotMutableError) {
      return invoiceNotMutableResponse(request, error);
    }
    return fromException(request, error, { stage: "invoice-delete" });
  }
}
