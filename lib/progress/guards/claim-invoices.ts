/**
 * The invoices of a claim: the one owner of "which invoices belong to this
 * claim" and "which states count" for the Progress guards (RA-8806).
 *
 * Before this module each guard typed its own rule. issue_invoice asked for
 * the exact state SENT, which an invoice leaves as soon as the customer
 * opens it. record_payment and close_claim read only the newest invoice of
 * the report, so a draft variation invoice blocked a paid claim and an older
 * unpaid invoice was never looked at.
 *
 * Rules:
 *  - A claim's invoices are every Invoice row with the claim's reportId,
 *    whoever raised it. Attaching one needs access to the report, so a
 *    manager's invoice counts as much as the owner's.
 *    A report can hold more than one (variation invoices copy reportId).
 *  - A CANCELLED invoice is not part of the claim's money.
 *  - "Issued" is ISSUED_STATUSES in lib/invoice-status.ts, not SENT.
 *  - "Settled" needs EVERY invoice that is not cancelled to be settled.
 *    A draft blocks, and the reason says what to do with it.
 *  - An issued invoice that asks for nothing (a reduction, or a nil one) is
 *    settled once it is sent. No payment can be recorded on it, so it could
 *    never become PAID and the claim could never be closed.
 *
 * No guard file reads `invoice` or `invoicePayment`, or names an invoice
 * state, except through this module. lib/__tests__/
 * claim-invoice-one-reader-guard.test.ts enforces that.
 */

import type { PrismaClient } from "@prisma/client";
import { formatCurrencyCents } from "@/lib/formatters";
import { isCancelled, isDraft, isIssued, isPaid } from "@/lib/invoice-status";
import { CREDIT_APPLIED_ACTION, creditCoversTotal } from "@/lib/invoices/credit-evidence";

/**
 * Most invoices read for one claim. A real claim has one invoice and a few
 * variations. Past the cap all three money steps refuse: they cannot answer
 * for rows they did not read.
 */
export const CLAIM_INVOICE_READ_CAP = 50;

/**
 * The invoice routes limit send, delete and manual payment entry to the user
 * who created the invoice, who need not be the person moving the claim. Each
 * refusal names the step it means.
 */
const CREATOR = "only the person who created that invoice can";

type Db = Pick<PrismaClient, "invoice" | "invoicePayment" | "invoiceAuditLog">;

export interface ClaimInvoice {
  id: string;
  /** The account the invoice sits under. */
  raisedBy: string;
  reportOwnerId: string | null;
  invoiceNumber: string | null;
  status: string;
  subtotalExGST: number;
  gstAmount: number;
  totalIncGST: number;
  amountDue: number;
  currency: string;
}

/**
 * Past the cap no rows are handed out, so no caller can answer a question
 * about the claim from part of it.
 */
export type ClaimInvoices =
  | { overCap: true }
  /** Every invoice of the report, newest first. */
  | { overCap: false; invoices: ClaimInvoice[] };

/** The name a person can find on the Invoices page. */
export function invoiceLabel(invoice: Pick<ClaimInvoice, "id" | "invoiceNumber">): string {
  return invoice.invoiceNumber || invoice.id;
}

function overCapReason(unanswered: string): string {
  return `More than ${CLAIM_INVOICE_READ_CAP} invoices for this report: cannot confirm ${unanswered}`;
}

export async function loadClaimInvoices(
  db: unknown,
  reportId: string,
): Promise<ClaimInvoices> {
  const prisma = db as Db;
  const rows = await prisma.invoice.findMany({
    where: { reportId },
    orderBy: { createdAt: "desc" },
    take: CLAIM_INVOICE_READ_CAP + 1,
    select: {
      id: true,
      userId: true,
      report: { select: { userId: true } },
      invoiceNumber: true,
      status: true,
      subtotalExGST: true,
      gstAmount: true,
      totalIncGST: true,
      amountDue: true,
      currency: true,
    },
  });
  if (rows.length > CLAIM_INVOICE_READ_CAP) return { overCap: true };
  const invoices = rows.map((row) => ({
    id: row.id,
    raisedBy: row.userId,
    reportOwnerId: row.report?.userId ?? null,
    invoiceNumber: row.invoiceNumber ?? null,
    status: String(row.status),
    subtotalExGST: Number(row.subtotalExGST),
    gstAmount: Number(row.gstAmount),
    totalIncGST: Number(row.totalIncGST),
    currency: row.currency,
    amountDue: Number(row.amountDue ?? 0),
  }));
  return { overCap: false, invoices };
}

export type Issued =
  | { issued: true; invoice: ClaimInvoice }
  | { issued: false; reason: string; invoice?: ClaimInvoice };

/**
 * The newest invoice that has been issued to the customer. When there is none,
 * the reason asks only for something that can be done: a draft can be sent,
 * any other state needs a new invoice.
 */
export function issuedInvoiceOf(claim: ClaimInvoices): Issued {
  if (claim.overCap) {
    return {
      issued: false,
      reason: overCapReason("which invoice is the issued one"),
    };
  }

  const found = claim.invoices.find((invoice) => isIssued(invoice.status));
  if (found) return { issued: true, invoice: found };

  const live = claim.invoices.filter(
    (invoice) => !isCancelled(invoice.status),
  );
  if (live.length === 0) {
    return { issued: false, reason: "No Invoice for this report" };
  }

  const draft = live.find((invoice) => isDraft(invoice.status));
  if (draft) {
    return {
      issued: false,
      invoice: draft,
      reason: `No issued Invoice for this report: invoice ${invoiceLabel(draft)} is still a draft and must be sent first (${CREATOR} send it)`,
    };
  }
  const [newest] = live;
  return {
    issued: false,
    invoice: newest,
    reason: `No issued Invoice for this report: invoice ${invoiceLabel(newest)} has status=${newest.status}, which does not count. Create and send a new invoice`,
  };
}

/**
 * Which rule decides that one invoice is settled.
 *  - "paid_state": the state must be PAID (close_claim, the strict check).
 *  - "paid_or_nothing_due": PAID, or issued with nothing left to pay
 *    (record_payment, as before RA-8806).
 */
export type SettledRule = "paid_state" | "paid_or_nothing_due";

export type Settlement =
  | { settled: true; invoices: ClaimInvoice[] }
  | { settled: false; /** Everything is paid; a payment still has to be reconciled. */ onlyReconcile?: true; reason: string; invoice?: ClaimInvoice };

function isSettled(invoice: ClaimInvoice, rule: SettledRule): boolean {
  if (isPaid(invoice.status)) return true;
  if (isIssued(invoice.status) && invoice.totalIncGST <= 0 && invoice.amountDue <= 0) return true;
  if (rule !== "paid_or_nothing_due") return false;
  return (
    isIssued(invoice.status) &&
    Number.isFinite(invoice.amountDue) &&
    invoice.amountDue <= 0.01
  );
}

/**
 * Are all of the claim's invoices settled? Answers with the invoice that
 * blocks, oldest first, and a reason a person can act on.
 */
export function settlementOf(
  claim: ClaimInvoices,
  rule: SettledRule,
): Settlement {
  if (claim.overCap) {
    return {
      settled: false,
      reason: overCapReason("that every invoice is settled"),
    };
  }

  const live = claim.invoices.filter(
    (invoice) => !isCancelled(invoice.status),
  );
  if (live.length === 0) {
    return { settled: false, reason: "No Invoice for this report" };
  }

  for (const invoice of [...live].reverse()) {
    if (isDraft(invoice.status)) {
      return {
        settled: false,
        invoice,
        reason: `Invoice ${invoiceLabel(invoice)} is still a draft: send it or delete it first (${CREATOR} do either)`,
      };
    }
    if (!isSettled(invoice, rule)) {
      // Only an issued invoice takes a manual payment.
      const who = isIssued(invoice.status)
        ? ` (${CREATOR} record a manual payment on it)`
        : "";
      return {
        settled: false,
        invoice,
        reason: `Invoice ${invoiceLabel(invoice)} is marked as ${invoice.status.toLowerCase().replace(/_/g, " ")} and is not settled. Amount due ${formatCurrencyCents(invoice.amountDue, { currency: invoice.currency })}${who}`,
      };
    }
  }

  return { settled: true, invoices: live };
}

export async function hasUnreconciledPayment(
  db: Pick<PrismaClient, "invoicePayment">,
  invoiceId: string | { in: string[] },
): Promise<boolean> {
  const payment = await db.invoicePayment.findFirst({
    // Every payment this app records names its one invoice.
    where: { invoiceId, reconciled: false },
    select: { id: true },
  });
  return Boolean(payment);
}

/**
 * Both close paths require reconciliation across all non-cancelled invoices.
 * An invoice raised under an account we don't expect still blocks, because
 * closing over unpaid money is worse, but its number and balance stay private.
 */
export async function settlementForClose(
  db: unknown,
  claim: ClaimInvoices,
  knownAccounts: string[] = [],
): Promise<Settlement> {
  const settlement = settlementOf(claim, "paid_state");
  if (!settlement.settled) {
    const blocking = settlement.invoice;
    if (!blocking || blocking.raisedBy === blocking.reportOwnerId || knownAccounts.includes(blocking.raisedBy)) {
      return settlement;
    }
    return {
      settled: false,
      reason: "Someone else raised an invoice on this report and it isn't settled. Ask a manager or the business owner to check it.",
    };
  }
  const ids = settlement.invoices.map((invoice) => invoice.id);
  if (await hasUnreconciledPayment(db as Db, { in: ids })) {
    return {
      settled: false,
      onlyReconcile: true,
      reason: "Reconcile outstanding payments on this claim before closing.",
    };
  }
  return settlement;
}

/**
 * The invoices, of those given, that have no InvoicePayment row. One read.
 */
export async function invoicesWithoutPayment(
  db: unknown,
  invoices: ClaimInvoice[],
): Promise<ClaimInvoice[]> {
  if (invoices.length === 0) return [];
  const prisma = db as Db;
  const ids = invoices.map((invoice) => invoice.id);
  const rows = await prisma.invoicePayment.findMany({
    where: { invoiceId: { in: ids } },
    select: { invoiceId: true },
    distinct: ["invoiceId"],
    take: ids.length,
  });
  const withPayment = new Set(rows.map((row) => row.invoiceId));
  return invoices.filter((invoice) => !withPayment.has(invoice.id));
}

/**
 * The invoices, of those given, that no money settled: they are paid, and the
 * accounting system's own record shows credit notes covering the whole total
 * (lib/invoices/credit-evidence.ts). One read.
 */
export async function invoicesSettledByCredit(
  db: unknown,
  invoices: ClaimInvoice[],
): Promise<ClaimInvoice[]> {
  const paid = invoices.filter((invoice) => isPaid(invoice.status) && invoice.amountDue === 0);
  if (paid.length === 0) return [];
  const rows = await (db as Db).invoiceAuditLog.findMany({
    where: { invoiceId: { in: paid.map((invoice) => invoice.id) }, action: CREDIT_APPLIED_ACTION },
    select: { invoiceId: true, metadata: true },
    take: 1000,
  });
  return paid.filter((invoice) =>
    rows.some((row) => row.invoiceId === invoice.id && creditCoversTotal(row.metadata, invoice.totalIncGST)),
  );
}
