/**
 * RA-8809 — the one place that says whether a job's pricing is frozen.
 *
 * Once the client has approved the scope of work, or the estimate is approved
 * or locked, the figures only change through the variation workflow. Every write
 * that could change them asks here, and the answer comes from the report itself:
 * it never depends on a scope, estimate or approval row that may not exist yet.
 * Call it inside the transaction, after `lockReportForPricing`.
 */
import type { Prisma } from "@prisma/client";

export type PricingFreeze = {
  /** The client has approved the scope of work. */
  scopeApproved: boolean;
  /** An estimate for this report is approved or locked. */
  estimateFrozen: boolean;
};

export async function readPricingFreeze(
  tx: Prisma.TransactionClient,
  reportId: string,
): Promise<PricingFreeze> {
  const scopeApproval = await tx.reportApproval.findFirst({
    where: {
      reportId,
      approvalType: "SCOPE_OF_WORK",
      status: "APPROVED",
      respondedAt: { not: null },
    },
    select: { id: true },
  });
  const frozenEstimate = await tx.estimate.findFirst({
    where: { reportId, status: { in: ["APPROVED", "LOCKED"] } },
    select: { id: true },
  });
  return {
    scopeApproved: scopeApproval !== null,
    estimateFrozen: frozenEstimate !== null,
  };
}
