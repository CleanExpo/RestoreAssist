/**
 * RA-8809 — one lock per report for everything that decides what a job costs:
 * saving the scope, saving the estimate, moving the estimate on, and asking for
 * or recording the client's cost approval. Take it first inside the write
 * transaction, then read whatever the write depends on.
 */
import type { Prisma } from "@prisma/client";

/**
 * `FOR NO KEY UPDATE`: two holders exclude each other, while rows that only
 * point at the report can still be added.
 */
export async function lockReportForPricing(
  tx: Prisma.TransactionClient,
  reportId: string,
): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "Report" WHERE "id" = ${reportId} FOR NO KEY UPDATE`;
}
