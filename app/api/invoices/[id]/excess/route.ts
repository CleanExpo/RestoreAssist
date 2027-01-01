/**
 * Insurance excess split (gap 4, 17/12/2026).
 *
 * GET    — the linked pair (insurer invoice + homeowner excess invoice) for
 *          either side.
 * POST   — split the homeowner's excess off a DRAFT insurer invoice: a new
 *          homeowner invoice for the excess and a matching credit line on the
 *          insurer invoice. Both stay DRAFT; each is sent, paid and reminded
 *          on its own.
 * DELETE — undo the split while both invoices are still DRAFT.
 *
 * An OPTION, not the default (founder ruling 17/12/2026, 22:24): a business
 * chooses how it bills each client. The split is offered only when the
 * invoice is billed to a client the business has set as an INSURER
 * (Client.clientKind, the ClientKind enum from #2923) and the homeowner owes
 * an excess. A private or commercial client is billed in full as usual.
 *
 * Owner scoping follows every other invoice route (`userId` on the row).
 * The maths lives in lib/invoices/excess-split.ts.
 */
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { calculateInvoiceTotals, dollarsToCents } from "@/lib/invoices/calc";
import { getGstTreatmentForCurrency } from "@/lib/gst-rules";
import { inheritGstRate } from "@/lib/invoices/inherit-gst-rate";
import {
  InvoiceNotMutableError,
  lockInvoiceForMutation,
} from "@/lib/invoices/lock-invoice-for-mutation";
import {
  ExcessSplitError,
  excessSplitAvailableFor,
  isExcessSplitLine,
  planExcessSplit,
} from "@/lib/invoices/excess-split";
import { ROUNDING_LINE_CATEGORY } from "@/lib/invoices/rounding-line";
import { ownRecords } from "@/lib/auth/own-records";
import { closeStaleCheckouts } from "@/lib/invoices/checkout-session";
import { withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import { assertFinancialWriter } from "@/lib/auth/assert-tenancy";
import { assertMoneyViewer } from "@/lib/auth/redact-money";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const PAIR_SELECT = {
  id: true,
  invoiceNumber: true,
  status: true,
  payerRole: true,
  customerName: true,
  customerEmail: true,
  totalIncGST: true,
  amountPaid: true,
  amountDue: true,
  dueDate: true,
  currency: true,
  excessParentInvoiceId: true,
} as const;

class SplitConflict extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SplitConflict";
  }
}

async function gate(request: NextRequest, write: boolean) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return {
      error: apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      }),
    } as const;
  }
  const money = await assertMoneyViewer(session);
  if (!money.ok) {
    return {
      error: apiError(request, {
        code: money.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
        message: money.reason,
        status: money.status,
      }),
    } as const;
  }
  if (write) {
    const writer = await assertFinancialWriter(session);
    if (!writer.ok) {
      return {
        error: apiError(request, {
          code: writer.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
          message: writer.reason,
          status: writer.status,
        }),
      } as const;
    }
  }
  return { userId: session.user.id } as const;
}

function notMutable(request: NextRequest, error: InvoiceNotMutableError) {
  if (error.status === null) {
    return apiError(request, {
      code: "NOT_FOUND",
      message: "Invoice not found",
      status: 404,
    });
  }
  return apiError(request, {
    code: "CONFLICT",
    message: "The excess can only be split or undone while both invoices are drafts",
    status: 409,
  });
}

// GET /api/invoices/[id]/excess
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const g = await gate(request, false);
    if ("error" in g) return g.error;
    const { id } = await params;

    const mine = await ownRecords(g.userId);
    const invoice = await prisma.invoice.findFirst({
      where: { id, ...mine },
      select: {
        ...PAIR_SELECT,
        client: { select: { clientKind: true } },
        excessInvoice: { select: PAIR_SELECT },
      },
    });
    if (!invoice) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Invoice not found",
        status: 404,
      });
    }

    if (invoice.excessParentInvoiceId) {
      const insurer = await prisma.invoice.findFirst({
        where: { id: invoice.excessParentInvoiceId, ...mine },
        select: PAIR_SELECT,
      });
      const { excessInvoice: _ignored, client: _c, ...excess } = invoice;
      return NextResponse.json({ data: { insurer, excess, available: false } });
    }
    const { excessInvoice, client, ...insurer } = invoice;
    return NextResponse.json({
      data: {
        insurer: excessInvoice ? insurer : null,
        excess: excessInvoice,
        // Offered only for a job billed to an insurer-type client.
        available: !excessInvoice && excessSplitAvailableFor(client?.clientKind),
      },
    });
  } catch (error) {
    return fromException(request, error, { stage: "excess-get" });
  }
}

// POST /api/invoices/[id]/excess
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const g = await gate(request, true);
  if ("error" in g) return g.error;
  const userId = g.userId;
  const { id } = await params;

  // A double-submit must not mint two excess invoices (the unique index on
  // excessParentInvoiceId is the backstop).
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

      const excessDollars = Number(body?.excessAmount);
      if (!Number.isFinite(excessDollars) || excessDollars <= 0) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Enter the excess as an amount above zero",
          status: 400,
          fields: { excessAmount: "Must be above zero" },
        });
      }
      const excessCents = dollarsToCents(excessDollars);
      const homeowner = body?.homeowner ?? {};
      const name = typeof homeowner.name === "string" ? homeowner.name.trim() : "";
      const email = typeof homeowner.email === "string" ? homeowner.email.trim() : "";
      if (!name) {
        return apiError(request, {
          code: "VALIDATION",
          message: "The homeowner's name is required",
          status: 400,
          fields: { "homeowner.name": "Required" },
        });
      }
      if (!EMAIL_RE.test(email)) {
        return apiError(request, {
          code: "VALIDATION",
          message: "A valid homeowner email is required, so the excess invoice can be sent",
          status: 400,
          fields: { "homeowner.email": "Must be a valid email" },
        });
      }
      const phone =
        typeof homeowner.phone === "string" && homeowner.phone.trim()
          ? homeowner.phone.trim()
          : null;
      const address =
        typeof homeowner.address === "string" && homeowner.address.trim()
          ? homeowner.address.trim()
          : null;

      const result = await prisma.$transaction(async (tx) => {
        // RA-8273: lock the insurer invoice and re-check DRAFT under the lock.
        await lockInvoiceForMutation(tx, { id, userId, mutation: "edit" });

        const parent = await tx.invoice.findFirst({
          where: { id, ...(await ownRecords(userId, tx)) },
          select: {
            id: true,
            invoiceNumber: true,
            currency: true,
            totalIncGST: true,
            amountPaid: true,
            discountAmount: true,
            discountPercentage: true,
            shippingAmount: true,
            dueDate: true,
            terms: true,
            footer: true,
            reportId: true,
            estimateId: true,
            clientId: true,
            workspaceId: true,
            templateId: true,
            excessParentInvoiceId: true,
            client: { select: { clientKind: true } },
            excessInvoice: { select: { id: true } },
            lineItems: {
              orderBy: { sortOrder: "asc" },
              select: {
                quantity: true,
                unitPrice: true,
                gstRate: true,
                category: true,
                sortOrder: true,
              },
              take: 1000,
            },
          },
        });
        if (!parent) throw new InvoiceNotMutableError("edit", null);
        if (parent.excessParentInvoiceId) {
          throw new SplitConflict("This is already an excess invoice");
        }
        if (!excessSplitAvailableFor(parent.client?.clientKind)) {
          throw new SplitConflict(
            "The excess can be billed separately only when this invoice is for a client set up as an insurer",
          );
        }
        if (parent.excessInvoice) {
          throw new SplitConflict("The excess has already been split off this invoice");
        }
        if (parent.amountPaid > 0) {
          throw new SplitConflict("A payment is already recorded against this invoice");
        }
        if ((parent.discountAmount ?? 0) > 0 || (parent.discountPercentage ?? 0) > 0) {
          throw new SplitConflict(
            "Remove the discount (or put it on a line) before splitting off the excess",
          );
        }

        const treatment = getGstTreatmentForCurrency(parent.currency);
        // The job's rate: GST-free only when the invoice's own lines are.
        const pricedLines = parent.lineItems.filter(
          (l) => l.category !== ROUNDING_LINE_CATEGORY,
        );
        const gstRatePercent =
          inheritGstRate(pricedLines, treatment.ratePercent) === 0
            ? 0
            : treatment.ratePercent;

        const year = new Date().getFullYear();
        const sequence = await tx.invoiceSequence.upsert({
          where: { userId_year: { userId, year } },
          update: { lastNumber: { increment: 1 } },
          create: { userId, year, prefix: "RA", lastNumber: 1 },
        });
        const excessNumber = `${sequence.prefix}-${year}-${String(
          sequence.lastNumber,
        ).padStart(4, "0")}-X`;

        const plan = planExcessSplit({
          excessCents,
          insurerTotalIncGstCents: parent.totalIncGST,
          gstRatePercent,
          insurerInvoiceNumber: parent.invoiceNumber,
          excessInvoiceNumber: excessNumber,
        });

        const excess = await tx.invoice.create({
          data: {
            invoiceNumber: excessNumber,
            status: "DRAFT",
            invoiceDate: new Date(),
            dueDate: parent.dueDate,
            customerName: name,
            customerEmail: email,
            customerPhone: phone,
            customerAddress: address,
            subtotalExGST: plan.homeownerTotals.subtotalExGST,
            gstAmount: plan.homeownerTotals.gstAmount,
            totalIncGST: plan.homeownerTotals.totalIncGST,
            amountDue: plan.homeownerTotals.totalIncGST,
            currency: parent.currency,
            terms: parent.terms,
            footer: parent.footer,
            notes: `Insurance excess split from invoice ${parent.invoiceNumber}`,
            reportId: parent.reportId,
            estimateId: parent.estimateId,
            clientId: parent.clientId,
            workspaceId: parent.workspaceId,
            templateId: parent.templateId,
            source: "excess_split",
            payerRole: "HOMEOWNER",
            excessParentInvoiceId: parent.id,
            userId,
            lineItems: {
              create: plan.homeownerLines.map((l, i) => ({
                description: l.description,
                category: l.category,
                quantity: l.quantity,
                unitPrice: l.unitPrice,
                subtotal: l.subtotal,
                gstRate: l.gstRate,
                gstAmount: l.gstAmount,
                total: l.total,
                sortOrder: i,
              })),
            },
          },
          select: PAIR_SELECT,
        });

        const nextSort =
          parent.lineItems.reduce((m, l) => Math.max(m, l.sortOrder), -1) + 1;
        await tx.invoiceLineItem.createMany({
          data: plan.insurerCreditLines.map((l, i) => ({
            invoiceId: parent.id,
            description: l.description,
            category: l.category,
            quantity: l.quantity,
            unitPrice: l.unitPrice,
            subtotal: l.subtotal,
            gstRate: l.gstRate,
            gstAmount: l.gstAmount,
            total: l.total,
            sortOrder: nextSort + i,
          })),
        });

        // Header totals by the same rule the edit route uses, so saving the
        // draft unchanged later cannot move them.
        const totals = calculateInvoiceTotals({
          lineItems: [
            ...parent.lineItems,
            ...plan.insurerCreditLines.map((l) => ({
              quantity: l.quantity,
              unitPrice: l.unitPrice,
              gstRate: l.gstRate,
            })),
          ],
          shippingAmount: parent.shippingAmount ?? 0,
          defaultGstRatePercent: treatment.ratePercent,
        });
        const insurer = await tx.invoice.update({
          where: { id: parent.id, userId },
          data: {
            subtotalExGST: totals.subtotalExGST,
            gstAmount: totals.gstAmount,
            totalIncGST: totals.totalIncGST,
            amountDue: totals.totalIncGST,
            payerRole: "INSURER",
          },
          select: PAIR_SELECT,
        });

        await tx.invoiceAuditLog.create({
          data: {
            invoiceId: parent.id,
            userId,
            action: "excess_split",
            description: `Insurance excess split off to ${excessNumber}`,
            metadata: { excessInvoiceId: excess.id, excessCents },
          },
        });
        await tx.invoiceAuditLog.create({
          data: {
            invoiceId: excess.id,
            userId,
            action: "excess_split",
            description: `Created for the insurance excess on ${parent.invoiceNumber}`,
            metadata: { insurerInvoiceId: parent.id, excessCents },
          },
        });

        return { insurer, excess };
      });
      await closeStaleCheckouts(id);

      return NextResponse.json({ data: result }, { status: 201 });
    } catch (error) {
      if (error instanceof InvoiceNotMutableError) return notMutable(request, error);
      if (error instanceof ExcessSplitError) {
        return apiError(request, {
          code: "VALIDATION",
          message: error.message,
          status: 400,
          fields: { excessAmount: error.message },
        });
      }
      if (error instanceof SplitConflict) {
        return apiError(request, {
          code: "CONFLICT",
          message: error.message,
          status: 409,
        });
      }
      return fromException(request, error, { stage: "excess-split" });
    }
  });
}

// DELETE /api/invoices/[id]/excess — undo while both are drafts.
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const g = await gate(request, true);
  if ("error" in g) return g.error;
  const userId = g.userId;
  const { id } = await params;
  try {
    const start = await prisma.invoice.findFirst({
      where: { id, ...(await ownRecords(userId)) },
      select: {
        id: true,
        excessParentInvoiceId: true,
        excessInvoice: { select: { id: true } },
      },
    });
    if (!start) throw new InvoiceNotMutableError("edit", null);
    const insurerId = start.excessParentInvoiceId ?? start.id;
    const excessId = start.excessParentInvoiceId
      ? start.id
      : start.excessInvoice?.id;
    if (!excessId) throw new SplitConflict("This invoice has no excess split to undo");
    // First, while the rows naming its payment pages still exist.
    await closeStaleCheckouts(excessId);

    const result = await prisma.$transaction(async (tx) => {
      await lockInvoiceForMutation(tx, { id: insurerId, userId, mutation: "edit" });
      await lockInvoiceForMutation(tx, { id: excessId, userId, mutation: "edit" });

      const insurer = await tx.invoice.findFirst({
        where: { id: insurerId, userId },
        select: {
          currency: true,
          shippingAmount: true,
          discountAmount: true,
          discountPercentage: true,
          lineItems: {
            select: {
              id: true,
              quantity: true,
              unitPrice: true,
              gstRate: true,
              category: true,
              description: true,
            },
            take: 1000,
          },
        },
      });
      if (!insurer) throw new InvoiceNotMutableError("edit", null);

      const splitLineIds = insurer.lineItems.filter(isExcessSplitLine).map((l) => l.id);
      const remaining = insurer.lineItems.filter((l) => !isExcessSplitLine(l));

      await tx.invoiceLineItem.deleteMany({
        where: { id: { in: splitLineIds }, invoiceId: insurerId, invoice: { userId } },
      });
      await tx.invoice.delete({ where: { id: excessId, userId } });

      const treatment = getGstTreatmentForCurrency(insurer.currency);
      const totals = calculateInvoiceTotals({
        lineItems: remaining,
        discountAmount: insurer.discountAmount,
        discountPercentage: insurer.discountPercentage,
        shippingAmount: insurer.shippingAmount ?? 0,
        defaultGstRatePercent: treatment.ratePercent,
      });
      const updated = await tx.invoice.update({
        where: { id: insurerId, userId },
        data: {
          subtotalExGST: totals.subtotalExGST,
          gstAmount: totals.gstAmount,
          totalIncGST: totals.totalIncGST,
          amountDue: totals.totalIncGST,
          payerRole: null,
        },
        select: PAIR_SELECT,
      });
      await tx.invoiceAuditLog.create({
        data: {
          invoiceId: insurerId,
          userId,
          action: "excess_split_undone",
          description: "Insurance excess split undone; excess invoice removed",
          metadata: { excessInvoiceId: excessId },
        },
      });
      return updated;
    });
    await closeStaleCheckouts(insurerId);
    return NextResponse.json({ data: { insurer: result } });
  } catch (error) {
    if (error instanceof InvoiceNotMutableError) return notMutable(request, error);
    if (error instanceof SplitConflict) {
      return apiError(request, { code: "CONFLICT", message: error.message, status: 409 });
    }
    return fromException(request, error, { stage: "excess-undo" });
  }
}
