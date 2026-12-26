import type { Prisma } from "@prisma/client";

/**
 * RA-9326: raising a job's invoice moves its estimate from APPROVED to LOCKED
 * (app/api/inspections/[id]/generate-invoice). Deleting that invoice has to give
 * the lock back, or the job can never be invoiced again.
 *
 * Only for an invoice raised that way, and only when none of the job's invoices
 * from that estimate is left. The estimate goes back to APPROVED, not to draft:
 * its price is still the one the client said yes to. Call it in the transaction
 * that deleted the invoice.
 */
export async function releaseEstimateOfDeletedInvoice(
  tx: Prisma.TransactionClient,
  deleted: {
    estimateId: string | null;
    reportId: string | null;
    source: string | null;
  },
  actorId: string,
): Promise<void> {
  const { estimateId, reportId, source } = deleted;
  if (!estimateId || !reportId || !source?.startsWith("inspection:")) return;

  await tx.estimate.updateMany({
    where: {
      id: estimateId,
      reportId,
      status: "LOCKED",
      invoices: { none: { source } },
    },
    data: { status: "APPROVED", updatedBy: actorId },
  });
}
