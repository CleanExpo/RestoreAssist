/**
 * Deposit invoice on quote acceptance.
 *
 * When the terms that apply to a job ask for a deposit (business default,
 * the client's own terms, or the job's override; see payment-terms.ts), the
 * business gets a draft deposit invoice the moment the client accepts the
 * quote. It stays a DRAFT: the restorer reviews and sends it, nothing goes out
 * on its own.
 *
 * Idempotent: `Invoice.depositForEstimateId` is unique, so accepting the same
 * quote twice (or retrying) returns the deposit already raised.
 *
 * The deposit is the agreed percentage of the accepted quote's ex-GST and
 * inc-GST totals, so a quote that mixes taxable and GST-free lines keeps the
 * same GST share in its deposit.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { dollarsToCents } from "@/lib/invoices/calc";
import { getResourceTenantOwner } from "@/lib/organization-credits";
import { resolveUserGstTreatment } from "@/lib/gst/resolve-user-gst";
import { paymentSettingsOwnerId } from "@/lib/invoices/payment-settings";
import {
  dueDateFor,
  resolveTerms,
  termsSentence,
  type PaymentTerms,
} from "@/lib/invoices/payment-terms";

type Db = Prisma.TransactionClient | PrismaClient;

export type DepositOutcome =
  | { raised: true; existing: boolean; invoiceId: string; invoiceNumber: string }
  | { raised: false; reason: string };

const TERMS_SELECT = {
  termsType: true,
  depositPercent: true,
  netDays: true,
  termsNote: true,
} as const;

/** Deposit figures in cents for an accepted quote. Pure. */
export function depositFigures(
  quote: { subtotalExGST: number | null; totalIncGST: number | null },
  terms: PaymentTerms,
): { exGst: number; gst: number; incGst: number } | null {
  if (terms.type !== "DEPOSIT" || !terms.depositPercent) return null;
  if (quote.totalIncGST === null || !Number.isFinite(quote.totalIncGST)) return null;
  const pct = terms.depositPercent / 100;
  const incGst = Math.round(dollarsToCents(quote.totalIncGST) * pct);
  const exRaw =
    quote.subtotalExGST !== null && Number.isFinite(quote.subtotalExGST)
      ? Math.round(dollarsToCents(quote.subtotalExGST) * pct)
      : incGst;
  const exGst = Math.min(exRaw, incGst);
  if (incGst <= 0) return null;
  return { exGst, gst: incGst - exGst, incGst };
}

export async function raiseDepositInvoice(
  estimateId: string,
  actorUserId: string,
  db: Db = prisma,
): Promise<DepositOutcome> {
  const existing = await db.invoice.findUnique({
    where: { depositForEstimateId: estimateId },
    select: { id: true, invoiceNumber: true },
  });
  if (existing) {
    return {
      raised: true,
      existing: true,
      invoiceId: existing.id,
      invoiceNumber: existing.invoiceNumber,
    };
  }

  const estimate = await db.estimate.findUnique({
    where: { id: estimateId },
    select: {
      id: true,
      userId: true,
      version: true,
      status: true,
      subtotalExGST: true,
      totalIncGST: true,
      ...TERMS_SELECT,
      report: {
        select: {
          id: true,
          title: true,
          propertyAddress: true,
          createdAt: true,
          client: {
            select: {
              id: true,
              userId: true,
              name: true,
              email: true,
              phone: true,
              address: true,
              ...TERMS_SELECT,
            },
          },
        },
      },
    },
  });
  if (!estimate) return { raised: false, reason: "Quote not found" };
  if (estimate.status !== "APPROVED" && estimate.status !== "LOCKED") {
    return { raised: false, reason: "The client has not accepted this quote" };
  }
  const client = estimate.report?.client;
  if (!estimate.report || !client || client.userId !== estimate.userId) {
    return { raised: false, reason: "The job has no client to invoice" };
  }

  const settingsOwner = await paymentSettingsOwnerId(estimate.userId);
  const business = await db.businessPaymentSettings.findUnique({
    where: { userId: settingsOwner },
    select: TERMS_SELECT,
  });
  const terms = resolveTerms({ job: estimate, client, business });
  const figures = depositFigures(estimate, terms);
  if (!figures) return { raised: false, reason: "No deposit applies to this job" };

  const billingUserId = await getResourceTenantOwner(
    estimate.userId,
    estimate.report.createdAt,
  );
  if (!billingUserId) return { raised: false, reason: "No business to bill from" };
  const gst = await resolveUserGstTreatment(billingUserId);

  const now = new Date();
  const year = now.getFullYear();
  const sequence = await db.invoiceSequence.upsert({
    where: { userId_year: { userId: billingUserId, year } },
    update: { lastNumber: { increment: 1 } },
    create: { userId: billingUserId, year, prefix: "RA", lastNumber: 1 },
  });
  const invoiceNumber = `${sequence.prefix}-${year}-${String(sequence.lastNumber).padStart(4, "0")}`;
  const gstRate =
    figures.exGst > 0 && figures.gst > 0
      ? Math.round((figures.gst / figures.exGst) * 10000) / 100
      : 0;

  const invoice = await db.invoice.create({
    data: {
      invoiceNumber,
      status: "DRAFT",
      userId: billingUserId,
      reportId: estimate.report.id,
      depositForEstimateId: estimate.id,
      clientId: client.id,
      customerName: client.name,
      customerEmail: client.email,
      customerPhone: client.phone,
      customerAddress: client.address ?? estimate.report.propertyAddress,
      reportTitleSnapshot: estimate.report.title,
      reportAddressSnapshot: estimate.report.propertyAddress,
      estimateRefSnapshot: `Estimate-${estimate.id.slice(0, 8)}-v${estimate.version}`,
      clientNameSnapshot: client.name,
      invoiceDate: now,
      dueDate: dueDateFor(terms, now, "deposit"),
      subtotalExGST: figures.exGst,
      gstAmount: figures.gst,
      totalIncGST: figures.incGst,
      amountDue: figures.incGst,
      currency: gst.currency,
      terms: termsSentence(terms),
      notes: `Deposit on accepted quote ${estimate.id} (version ${estimate.version}). The final invoice deducts it.`,
      source: `deposit:estimate:${estimate.id}`,
      lineItems: {
        create: [
          {
            description: `Deposit (${terms.depositPercent}%) on accepted quote, version ${estimate.version}`,
            category: "Deposit",
            quantity: 1,
            unitPrice: figures.exGst,
            subtotal: figures.exGst,
            gstRate,
            gstAmount: figures.gst,
            total: figures.incGst,
            sortOrder: 0,
            unit: "item",
            taxType: figures.gst > 0 ? gst.xeroTaxType : "EXEMPTOUTPUT",
          },
        ],
      },
    },
    select: { id: true, invoiceNumber: true },
  });

  await db.invoiceAuditLog.create({
    data: {
      invoiceId: invoice.id,
      userId: actorUserId,
      action: "created",
      description: `Deposit invoice ${invoiceNumber} raised when the client accepted the quote`,
    },
  });

  return {
    raised: true,
    existing: false,
    invoiceId: invoice.id,
    invoiceNumber: invoice.invoiceNumber,
  };
}

/** Deposit statuses that no longer count against the final invoice. */
export const VOIDED_DEPOSIT_STATUSES = ["CANCELLED", "WRITTEN_OFF", "REFUNDED"] as const;

/**
 * The line that takes an already-invoiced deposit off the final invoice.
 * Negative amounts, same GST share as the deposit. Pure.
 */
export function depositDeductionLine(
  deposit: {
    invoiceNumber: string;
    subtotalExGST: number;
    gstAmount: number;
    totalIncGST: number;
  },
  taxableXeroTaxType: string,
) {
  return {
    description: `Less deposit invoiced (${deposit.invoiceNumber})`,
    category: "Deposit",
    quantity: 1,
    unitPrice: -deposit.subtotalExGST,
    subtotal: -deposit.subtotalExGST,
    gstRate:
      deposit.subtotalExGST > 0 && deposit.gstAmount > 0
        ? Math.round((deposit.gstAmount / deposit.subtotalExGST) * 10000) / 100
        : 0,
    gstAmount: -deposit.gstAmount,
    total: -deposit.totalIncGST,
    unit: "item",
    isPassThrough: false,
    taxType: deposit.gstAmount > 0 ? taxableXeroTaxType : "EXEMPTOUTPUT",
  };
}
