/**
 * RA-8680 — the one owner of "which invoice belongs to this job".
 *
 * A job's invoice is the newest invoice on the job's report that carries the
 * job's own source tag (`inspection:<id>`) and belongs to one of the job's
 * invoice accounts (`jobInvoiceOwnerIds`):
 * app/api/inspections/[id]/generate-invoice/route.ts writes the tag, under the
 * job owner's account or, when the business owner or a manager raises it on a
 * colleague's job, under the business owner's (RA-8066). The tag alone is not
 * proof, because POST /api/invoices accepts a source from the request. The
 * close gate (lib/lifecycle/load-context.ts) and the close summary
 * (lib/ai/lifecycle/on-close.ts) both ask through this function, so the
 * invoice whose payment unlocks the close is the invoice whose total is in the
 * summary. The server decides; an invoice ID from the browser is never used.
 */
import type { Prisma } from "@prisma/client";
import { getResourceTenantOwner } from "@/lib/organization-credits";
import { prisma } from "@/lib/prisma";

/**
 * The accounts a job's invoice may sit under: the job owner's, and the owner of
 * the business the job belongs to when that can be proven.
 */
export async function jobInvoiceOwnerIds(job: {
  userId: string;
  createdAt: Date;
}): Promise<string[]> {
  const businessOwnerId = await getResourceTenantOwner(
    job.userId,
    job.createdAt,
  );
  return businessOwnerId && businessOwnerId !== job.userId
    ? [job.userId, businessOwnerId]
    : [job.userId];
}

/** `jobInvoiceOwnerIds` for a caller that holds only the job's id. */
export async function loadJobInvoiceOwnerIds(
  inspectionId: string,
): Promise<string[]> {
  const job = await prisma.inspection.findUnique({
    where: { id: inspectionId },
    select: { userId: true, createdAt: true },
  });
  return job ? jobInvoiceOwnerIds(job) : [];
}

/**
 * The same accounts for a claim, which may have a report but no job yet.
 * `job` is the job they were worked out from, so the caller can check that it
 * is still the claim's job once its rows are locked.
 */
export async function claimInvoiceAccounts(claim: {
  inspectionId: string | null;
  reportId: string;
}): Promise<{ ownerIds: string[]; job: { id: string; userId: string } | null }> {
  const select = { id: true, userId: true, createdAt: true };
  const job = await prisma.inspection.findFirst({
    where: claim.inspectionId ? { id: claim.inspectionId } : { reportId: claim.reportId },
    select,
  });
  const source = job ?? (await prisma.report.findUnique({ where: { id: claim.reportId }, select }));
  return {
    ownerIds: source ? await jobInvoiceOwnerIds(source) : [],
    job: job && { id: job.id, userId: job.userId },
  };
}

export function inspectionInvoiceQuery(
  inspectionId: string,
  reportId: string,
  invoiceOwnerIds: string[],
) {
  return {
    where: {
      reportId,
      source: `inspection:${inspectionId}`,
      userId: { in: invoiceOwnerIds },
    },
    orderBy: { invoiceDate: "desc" },
  } satisfies Pick<Prisma.InvoiceFindFirstArgs, "where" | "orderBy">;
}
