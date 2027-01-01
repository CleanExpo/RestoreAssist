/**
 * The two reads the final invoice needs about payment terms: which terms
 * apply to this job, and the deposit (if any) already invoiced on the quote.
 * Kept out of the route so the route's own tests can stand them in.
 */
import { prisma } from "@/lib/prisma";
import { paymentSettingsOwnerId } from "@/lib/invoices/payment-settings";
import { resolveTerms, type StoredTerms } from "@/lib/invoices/payment-terms";
import { VOIDED_DEPOSIT_STATUSES } from "@/lib/invoices/deposit-invoice";

const TERMS_SELECT = {
  termsType: true,
  depositPercent: true,
  netDays: true,
  termsNote: true,
} as const;

export async function loadJobTerms(input: {
  jobOwnerId: string;
  clientId: string;
  job: StoredTerms;
}) {
  const [client, business] = await Promise.all([
    prisma.client.findUnique({ where: { id: input.clientId }, select: TERMS_SELECT }),
    paymentSettingsOwnerId(input.jobOwnerId).then((userId) =>
      prisma.businessPaymentSettings.findUnique({
        where: { userId },
        select: TERMS_SELECT,
      }),
    ),
  ]);
  return resolveTerms({ job: input.job, client, business });
}

/** The deposit invoiced on this quote that still counts, or null. */
export async function loadDeductibleDeposit(estimateId: string) {
  const deposit = await prisma.invoice.findUnique({
    where: { depositForEstimateId: estimateId },
    select: {
      invoiceNumber: true,
      status: true,
      subtotalExGST: true,
      gstAmount: true,
      totalIncGST: true,
    },
  });
  if (!deposit) return null;
  if ((VOIDED_DEPOSIT_STATUSES as readonly string[]).includes(deposit.status)) {
    return null;
  }
  return deposit;
}
