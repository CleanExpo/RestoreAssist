/**
 * RA-8680 — the one owner of "which invoice belongs to this job".
 *
 * A job's invoice is the newest invoice on the job's report that carries the
 * job's own source tag (`inspection:<id>`) and belongs to the job's owner:
 * app/api/inspections/[id]/generate-invoice/route.ts writes the tag, and only
 * for the owner's own job. The tag alone is not proof, because POST
 * /api/invoices accepts a source from the request. The close gate
 * (lib/lifecycle/load-context.ts) and the close summary
 * (lib/ai/lifecycle/on-close.ts) both ask through this function, so the
 * invoice whose payment unlocks the close is the invoice whose total is in the
 * summary. The server decides; an invoice ID from the browser is never used.
 */
import type { Prisma } from "@prisma/client";

export function inspectionInvoiceQuery(
  inspectionId: string,
  reportId: string,
  jobOwnerId: string,
) {
  return {
    where: {
      reportId,
      source: `inspection:${inspectionId}`,
      userId: jobOwnerId,
    },
    orderBy: { invoiceDate: "desc" },
  } satisfies Pick<Prisma.InvoiceFindFirstArgs, "where" | "orderBy">;
}
