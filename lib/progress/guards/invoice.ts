/**
 * Invoice / close-out guards.
 *
 * Board evidence contract (00-board-minutes.md §5.2):
 *
 *  DRYING_CERTIFIED → CLOSEOUT (initiate_closeout)
 *    - No open ScopeVariation in PENDING
 *    - No unresolved HIGH/CRITICAL WHSIncident
 *    - Drying still met and signed off on the latest readings (RA-8804): one
 *      added after "Certify drying" still holds the claim
 *
 *  CLOSEOUT → INVOICE_ISSUED (issue_invoice)
 *    - An issued Invoice exists for the Report (sent, or any state that can
 *      only follow sending: see ISSUED_STATUSES in lib/invoice-status.ts)
 *    - Invoice.totalIncGST > 0
 *    - GST consistent (subtotal + gst = totalIncGST, tolerance ±1 cent)
 *
 *  INVOICE_ISSUED → INVOICE_PAID (record_payment)
 *    - Every invoice of the Report that is not cancelled is paid, or is
 *      issued with nothing left to pay
 *    - At least one InvoicePayment row against each of them, or proof that
 *      credit notes in the accounting system covered the whole of it
 *      (founder ruling 25/12/2026, RA-8807)
 *
 *  CLOSEOUT → DRYING_ACTIVE (reopen_drying)
 *  No DB gate — admin-only transition enforced by permissions.
 *
 * RA-8806: which invoices belong to the claim, and which states count, is
 * owned by ./claim-invoices. This file does not read invoices itself.
 */

import type { PrismaClient } from "@prisma/client";
import { incidentCount, unresolvedBlockingIncidents } from "@/lib/whs/unresolved";
import { certifyDryingGuard } from "./drying";
import type { GuardFn } from "./types";
import {
  invoiceLabel,
  invoicesSettledByCredit,
  invoicesWithoutPayment,
  issuedInvoiceOf,
  loadClaimInvoices,
  settlementOf,
} from "./claim-invoices";

const INCIDENT_READ_LIMIT = 100;

type Db = Pick<PrismaClient, "scopeVariation" | "wHSIncident">;

export const initiateCloseoutGuard: GuardFn = async (db, ctx) => {
  if (!ctx.inspectionId) {
    return {
      passed: false,
      reason: "initiate_closeout requires a linked Inspection",
      snapshot: {},
    };
  }
  const prisma = db as Db;

  const [pendingVariations, openWhs] = await Promise.all([
    prisma.scopeVariation.findMany({
      where: { inspectionId: ctx.inspectionId, status: "PENDING" },
      select: { id: true },
      take: 100,
    }),
    prisma.wHSIncident.findMany({
      where: unresolvedBlockingIncidents(ctx.inspectionId),
      select: { id: true, severity: true },
      take: INCIDENT_READ_LIMIT,
    }),
  ]);

  if (pendingVariations.length > 0) {
    return {
      passed: false,
      reason: `${pendingVariations.length} PENDING ScopeVariation(s) must be resolved before closeout`,
      snapshot: { pendingVariations },
    };
  }
  if (openWhs.length > 0) {
    return {
      passed: false,
      reason: `${incidentCount(openWhs.length, INCIDENT_READ_LIMIT)} unresolved HIGH/CRITICAL WHSIncident(s) must be resolved before closeout`,
      snapshot: { openWhs },
    };
  }

  const drying = await certifyDryingGuard(db, ctx);
  if (!drying.passed) return drying;

  return {
    passed: true,
    snapshot: { pendingVariations: 0, openWhs: 0, drying: drying.snapshot },
  };
};

export const issueInvoiceGuard: GuardFn = async (db, ctx) => {
  const claim = await loadClaimInvoices(db, ctx.reportId);
  const issued = issuedInvoiceOf(claim);

  if (!issued.issued) {
    const named = issued.invoice;
    return {
      passed: false,
      reason: issued.reason,
      snapshot: named ? { invoiceId: named.id, status: named.status } : {},
    };
  }

  const { invoice } = issued;
  const total = Number(invoice.totalIncGST);
  const sub = Number(invoice.subtotalExGST);
  const gst = Number(invoice.gstAmount);

  if (!Number.isFinite(total) || total <= 0) {
    return {
      passed: false,
      reason: "Invoice totalIncGST must be > 0",
      snapshot: { invoiceId: invoice.id, totalIncGST: total },
    };
  }
  // Accounting paper — tolerance ±1 cent for rounding
  if (Math.abs(sub + gst - total) > 0.01) {
    return {
      passed: false,
      reason: `Invoice totals inconsistent: subtotal(${sub}) + gst(${gst}) != total(${total})`,
      snapshot: {
        invoiceId: invoice.id,
        subtotalExGST: sub,
        gstAmount: gst,
        totalIncGST: total,
      },
    };
  }

  return {
    passed: true,
    snapshot: {
      invoiceId: invoice.id,
      status: invoice.status,
      totalIncGST: total,
      subtotalExGST: sub,
      gstAmount: gst,
    },
  };
};

export const recordPaymentGuard: GuardFn = async (db, ctx) => {
  const claim = await loadClaimInvoices(db, ctx.reportId);
  const settlement = settlementOf(claim, "paid_or_nothing_due");

  if (!settlement.settled) {
    const blocking = settlement.invoice;
    return {
      passed: false,
      reason: settlement.reason,
      snapshot: blocking
        ? {
            invoiceId: blocking.id,
            status: blocking.status,
            amountDue: blocking.amountDue,
          }
        : {},
    };
  }

  // The payment-row rule is unchanged by RA-8806: a payment must be recorded
  // against each invoice. It now names the invoice that has none.
  const withoutPayment = await invoicesWithoutPayment(db, settlement.invoices);
  const credited = await invoicesSettledByCredit(db, withoutPayment);
  const unrecorded = withoutPayment.filter((invoice) => !credited.includes(invoice));
  if (unrecorded.length > 0) {
    const first = unrecorded[unrecorded.length - 1];
    return {
      passed: false,
      reason: `No InvoicePayment row for invoice ${invoiceLabel(first)}: payment must be recorded against the invoice`,
      snapshot: {
        invoiceId: first.id,
        invoicesWithoutPayment: unrecorded.map((invoice) => invoice.id),
      },
    };
  }

  const newest = settlement.invoices[0];
  return {
    passed: true,
    snapshot: {
      invoiceId: newest.id,
      status: newest.status,
      amountDue: newest.amountDue,
      invoiceIds: settlement.invoices.map((invoice) => invoice.id),
      invoicesWithPayment: settlement.invoices.length - credited.length,
      ...(credited.length > 0
        ? { invoicesSettledByCredit: credited.map((invoice) => invoice.id) }
        : {}),
    },
  };
};
