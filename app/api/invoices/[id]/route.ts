import { NextRequest, NextResponse } from "next/server";
import { reconcileJobItemSources } from "@/lib/consumables/job-consumables";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { isDraft, isCancelled } from "@/lib/invoice-status";
import { closeStaleCheckouts } from "@/lib/invoices/checkout-session";
import {
  InvoiceNotMutableError,
  lockInvoiceForMutation,
} from "@/lib/invoices/lock-invoice-for-mutation";
import { recordMutationAudit } from "@/lib/audit-log";
import { apiError, fromException } from "@/lib/api-errors";
import { validateAdjustments } from "@/lib/invoices/validate-adjustments";
import { lineSubtotalCents } from "@/lib/invoices/calc";
import { getInvoiceOnlinePayment } from "@/lib/invoices/online-payment-availability";
import { ROUNDING_LINE_CATEGORY } from "@/lib/invoices/rounding-line";
import {
  getGstTreatmentForCurrency,
  resolveLineGstRatePercent,
} from "@/lib/gst-rules";
import { assertMoneyViewer } from "@/lib/auth/redact-money";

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

    const invoice = await prisma.invoice.findUnique({
      where: {
        id,
        userId: session.user.id,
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
            jobItemSourceKind: true,
            jobItemSourceId: true,
            isPassThrough: true,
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
          select: {
            id: true,
            title: true,
            clientName: true,
            // Gap 3: the job, so the page can offer its consumables and receipts.
            inspection: { select: { id: true } },
          },
        },
        estimate: {
          select: { id: true, totalIncGST: true },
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

    // P1-MNY-01: the page is a client component and cannot read the server
    // flag or the firm's Stripe state; it shows Pay Online only when this is
    // available. The connected account id is deliberately not sent.
    const online = await getInvoiceOnlinePayment(invoice);
    const onlinePayment = online.available
      ? { available: true as const }
      : { available: false as const, reason: online.reason };

    return NextResponse.json({ invoice: { ...invoice, onlinePayment } });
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
        userId: session.user.id,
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

    const body = await request.json();
    const {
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
    } = body;

    // If line items are provided, recalculate financials
    let updateData: any = {
      customerName,
      customerEmail,
      customerPhone,
      customerAddress,
      customerABN,
      invoiceDate: invoiceDate ? new Date(invoiceDate) : undefined,
      dueDate: dueDate ? new Date(dueDate) : undefined,
      notes,
      terms,
      footer,
      discountAmount,
      discountPercentage,
      shippingAmount,
    };

    if (lineItems && lineItems.length > 0) {
      let subtotalExGST = 0;
      let gstAmount = 0;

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
          // Kept only if it was already on this invoice (checked under the lock below).
          jobItemSourceKind:
            item.jobItemSourceKind === "consumable" || item.jobItemSourceKind === "receipt"
              ? (item.jobItemSourceKind as "consumable" | "receipt")
              : null,
          jobItemSourceId:
            typeof item.jobItemSourceId === "string" ? item.jobItemSourceId : null,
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

      // Validate adjustment fields before they touch the computed totals.
      // Unbounded / non-finite discounts or shipping would corrupt the
      // persisted subtotal, GST and total just like a bad line item.
      const adjustmentError = validateAdjustments(
        request,
        { discountAmount, discountPercentage, shippingAmount },
        subtotalExGST,
      );
      if (adjustmentError) return adjustmentError;

      // Apply discounts. Scale the accumulated per-item GST by the post-discount
      // ratio instead of recomputing at a flat 10% — a mixed-GST-rate invoice
      // (e.g. some GST-free items) would otherwise have its GST total corrupted.
      const preDiscountSubtotal = subtotalExGST;
      if (discountAmount) {
        subtotalExGST -= discountAmount;
        gstAmount = preDiscountSubtotal > 0 ? Math.round(gstAmount * (subtotalExGST / preDiscountSubtotal)) : 0;
      } else if (discountPercentage) {
        const discount = Math.round(subtotalExGST * (discountPercentage / 100));
        subtotalExGST -= discount;
        gstAmount = preDiscountSubtotal > 0 ? Math.round(gstAmount * (subtotalExGST / preDiscountSubtotal)) : 0;
      }

      // Add shipping
      if (shippingAmount) {
        subtotalExGST += shippingAmount;
        gstAmount += Math.round(shippingAmount * gstTreatment.rate);
      }

      const totalIncGST = subtotalExGST + gstAmount;

      updateData = {
        ...updateData,
        subtotalExGST,
        gstAmount,
        totalIncGST,
        amountDue: totalIncGST,
        currency: gstTreatment.currency,
      };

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

        // Gap 3 follow-up: which job consumables and receipts this invoice
        // bills, read from its current lines before they are replaced.
        const previousSources = await tx.invoiceLineItem.findMany({
          where: { invoiceId: id, invoice: { userId: session.user.id } },
          select: { jobItemSourceKind: true, jobItemSourceId: true },
          take: 1000,
        });
        const reconciled = reconcileJobItemSources(previousSources, processedLineItems);
        const release = reconciled.release;
        // A receipt is billed at cost (pass-through). Only a line still linked
        // to a receipt already on this invoice keeps that flag; the client's
        // own isPassThrough value is never trusted.
        const keptLines = reconciled.keptLines.map((l) => ({
          ...l,
          isPassThrough: l.jobItemSourceKind === "receipt" && !!l.jobItemSourceId,
        }));

        // Delete existing line items
        await tx.invoiceLineItem.deleteMany({
          where: { invoiceId: id, invoice: { userId: session.user.id } },
        });

        // An item whose lines were all removed goes back to unbilled, so it
        // can be billed again; one still on the invoice stays billed here.
        if (release.consumableIds.length > 0) {
          await tx.jobConsumableUsage.updateMany({
            where: { id: { in: release.consumableIds }, billedInvoiceId: id },
            data: { billedInvoiceId: null },
          });
        }
        if (release.receiptIds.length > 0) {
          await tx.jobExpenseReceipt.updateMany({
            where: { id: { in: release.receiptIds }, billedInvoiceId: id },
            data: { billedInvoiceId: null },
          });
        }

        // Update invoice and create new line items
        const updated = await tx.invoice.update({
          where: { id, userId: session.user.id },
          data: {
            ...updateData,
            lineItems: {
              create: keptLines,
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
      // Update invoice without line items. lineItems (and therefore
      // subtotalExGST) aren't being recomputed here, but discountAmount /
      // discountPercentage / shippingAmount still flow straight into
      // updateData and out to the Xero/QuickBooks/MYOB ledger exports, so
      // they need the same validation as the line-item path above — bounded
      // against the invoice's current persisted subtotal.
      const adjustmentError = validateAdjustments(
        request,
        { discountAmount, discountPercentage, shippingAmount },
        existing.subtotalExGST,
      );
      if (adjustmentError) return adjustmentError;

      const invoice = await prisma.$transaction(async (tx) => {
        await lockInvoiceForMutation(tx, {
          id,
          userId: session.user.id,
          mutation: "edit",
        });
        const updated = await tx.invoice.update({
          where: { id, userId: session.user.id },
          data: updateData,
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
        userId: session.user.id,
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
      // Consumables and receipts billed on this invoice go back to unbilled,
      // so they can be billed again. Only rows pointing at this invoice, which
      // the lock above has confirmed is the caller's and still deletable.
      await tx.jobConsumableUsage.updateMany({
        where: { billedInvoiceId: id },
        data: { billedInvoiceId: null },
      });
      await tx.jobExpenseReceipt.updateMany({
        where: { billedInvoiceId: id },
        data: { billedInvoiceId: null },
      });
      await tx.invoice.delete({ where: { id, userId: session.user.id } });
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
