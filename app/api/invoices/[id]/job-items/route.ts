/**
 * Gap 3 (17/12/2026) — add a job's consumables and receipts to a DRAFT invoice.
 *
 * POST { inspectionId, usageIds?: string[], receiptIds?: string[] }
 *
 * The user picks from the suggestions GET /api/inspections/[id]/job-items
 * returns; nothing is billed without that choice. Each chosen row is marked
 * billed to this invoice in the same transaction that adds its lines, and only
 * if it was still unbilled, so a double-submit or a second invoice cannot bill
 * it twice. Header totals use the edit route's own rule (calculateInvoiceTotals).
 */
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import { assertFinancialWriter, assertInspectionReadable } from "@/lib/auth/assert-tenancy";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import { withIdempotency } from "@/lib/idempotency";
import { calculateInvoiceTotals } from "@/lib/invoices/calc";
import { closeStaleCheckouts } from "@/lib/invoices/checkout-session";
import { getGstTreatmentForCurrency } from "@/lib/gst-rules";
import {
  InvoiceNotMutableError,
  lockInvoiceForMutation,
} from "@/lib/invoices/lock-invoice-for-mutation";
import { suggestJobItemLines } from "@/lib/consumables/job-consumables";

const MAX_IDS = 200;

class AddConflict extends Error {}

const ids = (v: unknown): string[] | null => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > MAX_IDS) return null;
  return v.every((x) => typeof x === "string" && x) ? [...new Set(v as string[])] : null;
};

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return apiError(request, { code: "UNAUTHORIZED", message: "Unauthorized", status: 401 });
  }
  for (const gate of [await assertMoneyViewer(session), await assertFinancialWriter(session)]) {
    if (!gate.ok) {
      return apiError(request, {
        code: gate.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
        message: gate.reason,
        status: gate.status,
      });
    }
  }
  const userId = session.user.id;
  const { id } = await params;

  return withIdempotency(request, userId, async (rawBody) => {
    try {
      let body: Record<string, unknown>;
      try {
        body = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        return apiError(request, { code: "VALIDATION", message: "Invalid JSON body", status: 400 });
      }
      const inspectionId = typeof body.inspectionId === "string" ? body.inspectionId : "";
      const usageIds = ids(body.usageIds);
      const receiptIds = ids(body.receiptIds);
      if (!inspectionId || !usageIds || !receiptIds || usageIds.length + receiptIds.length === 0) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Choose at least one consumable or receipt from this job",
          status: 400,
        });
      }

      const job = await assertInspectionReadable(session, inspectionId);
      if (!job.ok) {
        return apiError(request, { code: "NOT_FOUND", message: "Inspection not found", status: 404 });
      }

      const invoice = await prisma.$transaction(async (tx) => {
        await lockInvoiceForMutation(tx, { id, userId, mutation: "edit" });
        const inv = await tx.invoice.findFirst({
          where: { id, userId },
          select: {
            id: true,
            invoiceNumber: true,
            currency: true,
            reportId: true,
            amountPaid: true,
            discountAmount: true,
            discountPercentage: true,
            shippingAmount: true,
            lineItems: {
              select: { quantity: true, unitPrice: true, gstRate: true, sortOrder: true },
              take: 1000,
            },
          },
        });
        if (!inv) throw new InvoiceNotMutableError("edit", null);

        const insp = await tx.inspection.findFirst({
          where: { id: inspectionId },
          select: { reportId: true },
        });
        if (inv.reportId && insp?.reportId && inv.reportId !== insp.reportId) {
          throw new AddConflict("This invoice belongs to a different job");
        }

        const unbilled = { inspectionId, billedInvoiceId: null };
        const [usages, receipts] = await Promise.all([
          usageIds.length
            ? tx.jobConsumableUsage.findMany({
                where: { id: { in: usageIds }, ...unbilled },
                select: { id: true, name: true, quantity: true, unitRateCents: true, billedInvoiceId: true },
                take: MAX_IDS,
              })
            : Promise.resolve([]),
          receiptIds.length
            ? tx.jobExpenseReceipt.findMany({
                where: { id: { in: receiptIds }, ...unbilled },
                select: {
                  id: true,
                  description: true,
                  supplier: true,
                  amountCents: true,
                  gstIncluded: true,
                  billedInvoiceId: true,
                },
                take: MAX_IDS,
              })
            : Promise.resolve([]),
        ]);
        if (usages.length !== usageIds.length || receipts.length !== receiptIds.length) {
          throw new AddConflict("Some items are not on this job or are already billed");
        }

        const treatment = getGstTreatmentForCurrency(inv.currency);
        const { lines, unpriced } = suggestJobItemLines({
          usages,
          receipts,
          gstRatePercent: treatment.ratePercent,
        });
        if (unpriced.length > 0) {
          throw new AddConflict(
            `Add a rate for ${unpriced.map((u) => u.name).join(", ")} to your consumables list first`,
          );
        }

        // Claim the rows only if still unbilled; a race loses here.
        const claimU = usageIds.length
          ? await tx.jobConsumableUsage.updateMany({
              where: { id: { in: usageIds }, ...unbilled },
              data: { billedInvoiceId: inv.id },
            })
          : { count: 0 };
        const claimR = receiptIds.length
          ? await tx.jobExpenseReceipt.updateMany({
              where: { id: { in: receiptIds }, ...unbilled },
              data: { billedInvoiceId: inv.id },
            })
          : { count: 0 };
        if (claimU.count !== usageIds.length || claimR.count !== receiptIds.length) {
          throw new AddConflict("Some items were billed by someone else just now");
        }

        const nextSort = inv.lineItems.reduce((m, l) => Math.max(m, l.sortOrder), -1) + 1;
        await tx.invoiceLineItem.createMany({
          data: lines.map((l, i) => ({
            invoiceId: inv.id,
            description: l.description,
            category: l.category,
            quantity: l.quantity,
            unitPrice: l.unitPrice,
            subtotal: l.subtotal,
            gstRate: l.gstRate,
            gstAmount: l.gstAmount,
            total: l.total,
            isPassThrough: l.isPassThrough,
            sortOrder: nextSort + i,
            jobItemSourceKind: l.sourceKind,
            jobItemSourceId: l.sourceId,
          })),
        });

        const totals = calculateInvoiceTotals({
          lineItems: [...inv.lineItems, ...lines],
          discountAmount: inv.discountAmount,
          discountPercentage: inv.discountPercentage,
          shippingAmount: inv.shippingAmount ?? 0,
          defaultGstRatePercent: treatment.ratePercent,
        });
        const updated = await tx.invoice.update({
          where: { id: inv.id, userId },
          data: {
            subtotalExGST: totals.subtotalExGST,
            gstAmount: totals.gstAmount,
            totalIncGST: totals.totalIncGST,
            amountDue: totals.totalIncGST - inv.amountPaid,
          },
          select: { id: true, invoiceNumber: true, subtotalExGST: true, gstAmount: true, totalIncGST: true, amountDue: true },
        });
        await tx.invoiceAuditLog.create({
          data: {
            invoiceId: inv.id,
            userId,
            action: "job_items_added",
            description: `Added ${usages.length} consumable(s) and ${receipts.length} receipt(s) from the job`,
            metadata: { inspectionId, usageIds, receiptIds },
          },
        });
        return { ...updated, linesAdded: lines.length };
      });

      // The balance changed, so a payment page for the old amount must not stay open.
      await closeStaleCheckouts(id);
      return NextResponse.json({ data: invoice }, { status: 201 });
    } catch (error) {
      if (error instanceof InvoiceNotMutableError) {
        return error.status === null
          ? apiError(request, { code: "NOT_FOUND", message: "Invoice not found", status: 404 })
          : apiError(request, { code: "CONFLICT", message: "Only draft invoices can be added to", status: 409 });
      }
      if (error instanceof AddConflict) {
        return apiError(request, { code: "CONFLICT", message: error.message, status: 409 });
      }
      return fromException(request, error, { stage: "invoice-job-items" });
    }
  });
}
