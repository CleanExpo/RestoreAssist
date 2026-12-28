/**
 * RA-9326 — the one answer to "is this job's estimate already on a bill?".
 *
 * Raising the job's invoice locks its estimate, and the lock stays: the price is
 * still the one the client said yes to. What decides whether the job can be
 * invoiced is whether a bill for that estimate still stands. So deleting or
 * cancelling the only one lets the office raise it again, including for jobs
 * whose draft was deleted before this rule, and any other bill for the same
 * estimate stops a second one, however it was made.
 *
 * Call it inside the write transaction, after `lockReportForPricing`.
 */
import { ClaimState, type Prisma } from "@prisma/client";
import { mirrorClaimProgressLifecycleState } from "@/lib/claim-progress/mirror-lifecycle-state";
import {
  jobInvoiceOwnerIds,
  jobInvoiceTag,
} from "@/lib/lifecycle/inspection-invoice";

export async function billedInvoice(
  tx: Prisma.TransactionClient,
  job: {
    inspectionId: string;
    inspectionNumber: string;
    reportId: string;
    invoiceOwnerIds: string[];
    estimateId: string | null;
  },
) {
  const tag = jobInvoiceTag(job.inspectionId);
  const standing = await tx.invoice.findMany({
    where: {
      status: { not: "CANCELLED" },
      // A variation bills extra work, so the job itself is still to be billed.
      // Its link to the first invoice goes when that is deleted; its number stays.
      originalInvoiceId: null,
      NOT: { invoiceNumber: { endsWith: "-V" } },
      OR: [
        ...(job.estimateId ? [{ estimateId: job.estimateId }] : []),
        {
          reportId: job.reportId,
          userId: { in: job.invoiceOwnerIds },
          OR: [
            { source: tag },
            // How a job's invoice was marked before it carried the job's id.
            {
              source: "inspection",
              notes: { contains: job.inspectionNumber },
            },
          ],
        },
      ],
    },
    orderBy: { createdAt: "desc" },
    take: 50,
    select: {
      id: true,
      userId: true,
      reportId: true,
      source: true,
      estimateId: true,
      invoiceNumber: true,
      totalIncGST: true,
      // All of them: the reply says how many there are.
      lineItems: { orderBy: { sortOrder: "asc" }, select: { id: true } },
    },
  });
  const theJobs = standing.find(
    (i) =>
      i.source === tag &&
      i.estimateId !== null &&
      i.reportId === job.reportId &&
      job.invoiceOwnerIds.includes(i.userId),
  );
  if (theJobs) return { kind: "job" as const, invoice: theJobs };
  const other = standing[0];
  return other ? { kind: "other" as const, invoice: other } : null;
}

/**
 * Raising a job's invoice shows its claim as invoiced. When the only one has
 * just been deleted that is no longer so, and the claim goes back to closeout.
 * Call it in the transaction that deleted the invoice.
 */
export async function returnClaimToCloseout(
  tx: Prisma.TransactionClient,
  deleted: {
    userId: string;
    reportId: string | null;
    source: string | null;
    estimateId: string | null;
  },
): Promise<void> {
  if (!deleted.reportId) return;
  // The tag alone proves nothing (POST /api/invoices accepts one), so the job
  // is found from the report and has to match it.
  const jobs = await tx.inspection.findMany({
    where: { reportId: deleted.reportId },
    take: 50,
    select: {
      id: true,
      inspectionNumber: true,
      userId: true,
      createdAt: true,
      claimProgress: { select: { currentState: true } },
    },
  });
  // A bill made by hand has no tag. It is the job's when it bills the estimate of
  // the report's only job.
  const job =
    jobs.find((j) => jobInvoiceTag(j.id) === deleted.source) ??
    (deleted.estimateId && jobs.length === 1 ? jobs[0] : undefined);
  if (job?.claimProgress?.currentState !== ClaimState.INVOICE_ISSUED) return;
  const invoiceOwnerIds = await jobInvoiceOwnerIds(job);
  if (!invoiceOwnerIds.includes(deleted.userId)) return;
  const billed = await billedInvoice(tx, {
    inspectionId: job.id,
    inspectionNumber: job.inspectionNumber,
    reportId: deleted.reportId,
    invoiceOwnerIds,
    estimateId: deleted.estimateId,
  });
  if (billed) return;
  await mirrorClaimProgressLifecycleState(tx, {
    inspectionId: job.id,
    previousState: ClaimState.INVOICE_ISSUED,
    currentState: ClaimState.CLOSEOUT,
  });
}
