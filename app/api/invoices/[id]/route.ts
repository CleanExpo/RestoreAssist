import { Prisma } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";
import { reconcileJobItemSources } from "@/lib/consumables/job-consumables";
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
import { ROUNDING_LINE_CATEGORY } from "@/lib/invoices/rounding-line";
import { mergeAdjustments } from "@/lib/invoices/merge-adjustments";
import { getInvoiceOnlinePayment } from "@/lib/invoices/online-payment-availability";
import { getGstTreatmentForCurrency } from "@/lib/gst-rules";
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

/** Rolls back: someone saved the invoice after this page opened it. */
class ChangedSinceOpenedError extends Error {}

/** The version a page says it is looking at. */
function readVersion(value: unknown): Date {
  const at = typeof value === "string" ? new Date(value) : null;
  if (at && !Number.isNaN(at.getTime())) return at;
  throw new InvoiceInputError("expectedUpdatedAt must be a date", {
    expectedUpdatedAt: "Must be a date",
  });
}

/** Call under the row lock. */
async function refuseIfChanged(tx: Prisma.TransactionClient, id: string, openedAt: Date) {
  const saved = await tx.invoice.findUniqueOrThrow({
    where: { id },
    select: { updatedAt: true },
  });
  if (saved.updatedAt.getTime() !== openedAt.getTime()) {
    throw new ChangedSinceOpenedError();
  }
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
    // Asked once, before any transaction, which has a connection of its own.
    const mine = await ownRecords(session.user.id);
    const existing = await prisma.invoice.findUnique({
      where: {
        id,
        ...mine,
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
      currency,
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
    const clientId = readId(body.clientId, "clientId");
    const sentEmail = readText(body.customerEmail, "customerEmail");
    checkCurrency(currency, gstTreatment.currency);
    // A customer typed in by hand is another one when the name and the email
    // both change. One of them alone is a correction.
    const differs = (sent: string | null | undefined, saved: string | null) =>
      sent !== undefined && (sent ?? "").trim().toLowerCase() !== (saved ?? "").trim().toLowerCase();
    const clientChanged =
      (clientId !== undefined && clientId !== existing.clientId) ||
      (differs(customerName, existing.customerName) &&
        differs(sentEmail, existing.customerEmail));
    // Another customer's invoice says who it is for: nothing of the last one
    // may stay on it.
    for (const [field, value] of Object.entries({ customerName, customerEmail: sentEmail })) {
      if (value === undefined ? clientChanged : !value?.trim()) {
        throw new InvoiceInputError("Customer name and email are required", {
          [field]: "Required",
        });
      }
    }
    // One already saved in another form stays usable until it is changed.
    const customerEmail =
      sentEmail && sentEmail !== existing.customerEmail
        ? readEmail(sentEmail, "customerEmail")
        : sentEmail;
    const read =
      lineItems === undefined
        ? null
        : readLines(lineItems, gstTreatment, await savedRoundingLines(id));

    // D-021: a linked client is read back through this invoice.
    if (
      clientId &&
      clientChanged &&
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
    const openedAt = readVersion(expectedUpdatedAt);

    const invoicedOn = readDay(invoiceDate, "invoiceDate");
    const dueOn = readDay(dueDate, "dueDate");
    const moved = (sent: Date | undefined, saved: Date) =>
      sent !== undefined && sent.toISOString().slice(0, 10) !== saved.toISOString().slice(0, 10);
    // Dates it already had can be left as they are.
    if (moved(invoicedOn, existing.invoiceDate) || moved(dueOn, existing.dueDate)) {
      checkDueDate(invoicedOn ?? existing.invoiceDate, dueOn ?? existing.dueDate);
    }

    // Another email or client may be another customer. Whatever would stay on
    // the invoice from the last one has to be said to be theirs.
    const stays = (sent: string | null | undefined, saved: string | null) =>
      Boolean(saved?.trim()) && (sent === undefined ? !clientChanged : sent === saved);
    if (
      body.customerConfirmed !== true &&
      (clientChanged || differs(sentEmail, existing.customerEmail)) &&
      (stays(customerPhone, existing.customerPhone) ||
        stays(customerAddress, existing.customerAddress) ||
        stays(customerABN, existing.customerABN) ||
        (!clientChanged && existing.clientId !== null))
    ) {
      throw new InvoiceInputError(
        "The customer changed, and the phone, address, ABN or client on this invoice may be the last one's. Reload the page, check them, then save again.",
        { customerConfirmed: "Must be true once the customer's details were checked" },
      );
    }

    /** A detail not sent stays as it is, unless it was the former client's. */
    const keepOrClear = (value: string | null | undefined) =>
      value === undefined && clientChanged ? null : value;

    const updateData: any = {
      // Another customer isn't the client it was linked to, unless it says so.
      clientId: clientId === undefined && clientChanged ? null : clientId,
      customerName,
      customerEmail,
      customerPhone: keepOrClear(customerPhone),
      customerAddress: keepOrClear(customerAddress),
      customerABN: keepOrClear(customerABN),
      invoiceDate: invoicedOn,
      dueDate: dueOn,
      notes,
      terms,
      // Emptied on purpose, so the PDF must not put its usual words back. One
      // that never had any still gets them.
      footer: footer === null && existing.footer !== null ? "" : footer,
      // A link made for the former customer must not open this one's invoice.
      ...((customerEmail !== undefined && customerEmail !== existing.customerEmail) ||
      clientChanged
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

    if (read) {
      const { lines: sentLines, subtotalExGST, gstAmount } = read;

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
        await refuseIfChanged(tx, id, openedAt);

        const totals = await settleTotals(tx, { subtotalExGST, gstAmount });

        // A line already on the invoice is changed in place, so what the form
        // does not show stays with it: the estimate line it came from, its
        // account code, unit and tax type.
        const linesBefore = await tx.invoiceLineItem.findMany({
          where: { invoiceId: id },
          select: {
            id: true,
            gstRate: true,
            estimateLineItemId: true,
            jobItemSourceKind: true,
            jobItemSourceId: true,
          },
        });
        const savedLines = new Map(linesBefore.map((line) => [line.id, line]));
        await checkEstimateLines(
          tx,
          sentLines
            .filter(
              ({ id: lineId, fields }) =>
                fields.estimateLineItemId !==
                savedLines.get(lineId ?? "")?.estimateLineItemId,
            )
            .map(({ fields }) => fields.estimateLineItemId),
          existing.estimateId,
        );
        const update: Prisma.InvoiceLineItemUpdateWithWhereUniqueWithoutInvoiceInput[] =
          [];
        const create: Prisma.InvoiceLineItemCreateWithoutInvoiceInput[] = [];
        for (const line of sentLines) {
          const saved = savedLines.get(line.id ?? "");
          if (line.id === null) {
            create.push(line.fields);
            continue;
          }
          if (saved === undefined) {
            throw new InvoiceInputError("A line names a saved line that is not on this invoice", {
              lineItems: "id must be a line of this invoice, or left out for a new one",
            });
          }
          savedLines.delete(line.id);
          update.push({
            where: { id: line.id },
            data: {
              ...line.fields,
              // The tax type names the rate, so it changes when the rate does.
              ...(saved.gstRate === line.fields.gstRate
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

        // Gap 3: a job consumable or receipt whose lines were all removed goes
        // back to unbilled, so it can be billed again. What is left in
        // savedLines is what this edit removes; a line that stays keeps its
        // link, because it is changed in place.
        const { release } = reconcileJobItemSources(
          linesBefore,
          linesBefore.filter((line) => !savedLines.has(line.id)),
        );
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

        // Update the invoice, and add or remove lines
        const updated = await tx.invoice.update({
          where: { id, ...mine },
          data: {
            ...updateData,
            ...totals,
            lineItems: {
              deleteMany: { id: { in: [...savedLines.keys()] } },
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
          lineCount: sentLines.length,
        },
        request,
      });
      return NextResponse.json({ invoice });
    } else {
      // An amount over the lines is refused below, once they are read.
      const adjustmentError = validateAdjustments(
        request,
        { discountAmount, discountPercentage, shippingAmount },
        MAX_CENTS,
      );
      if (adjustmentError) return adjustmentError;

      // The lines stay as they are. A discount or shipping change still moves
      // the totals, which the ledger exports and the customer's invoice use.
      const invoice = await prisma.$transaction(async (tx) => {
        await lockInvoiceForMutation(tx, {
          id,
          userId: session.user.id,
          mutation: "edit",
        });
        await refuseIfChanged(tx, id, openedAt);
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
          where: { id, ...mine },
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
    if (error instanceof InvoiceInputError) {
      return apiError(request, {
        code: "VALIDATION",
        message: error.message,
        status: 400,
        fields: error.fields,
      });
    }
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

/** What each Rounding line on the invoice comes to, by its id. */
async function savedRoundingLines(invoiceId: string): Promise<Map<string, number>> {
  const lines = await prisma.invoiceLineItem.findMany({
    where: { invoiceId, category: ROUNDING_LINE_CATEGORY },
    select: { id: true, subtotal: true },
  });
  return new Map(lines.map(({ id, subtotal }) => [id, subtotal]));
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
    const mine = await ownRecords(session.user.id);
    const invoice = await prisma.invoice.findUnique({
      where: {
        id,
        ...mine,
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

    // What is deleted is what the person was looking at, never a newer draft.
    const sent = request.nextUrl.searchParams.get("expectedUpdatedAt");
    if (sent === null) {
      return apiError(request, {
        code: "CONFLICT",
        message:
          "This page is out of date, so nothing was deleted. Reload it, then delete the invoice if it should still go.",
        status: 409,
      });
    }
    const openedAt = readVersion(sent);
    if (invoice.updatedAt.getTime() !== openedAt.getTime()) throw new ChangedSinceOpenedError();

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
      await refuseIfChanged(tx, id, openedAt);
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
      await tx.invoice.delete({ where: { id, ...mine } });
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
    if (error instanceof InvoiceInputError) {
      return apiError(request, {
        code: "VALIDATION",
        message: error.message,
        status: 400,
        fields: error.fields,
      });
    }
    if (error instanceof ChangedSinceOpenedError) {
      return apiError(request, {
        code: "CONFLICT",
        message:
          "This invoice was changed after you opened it, so it was not deleted. Look at the latest version, then delete it if it should still go.",
        status: 409,
      });
    }
    return fromException(request, error, { stage: "invoice-delete" });
  }
}
