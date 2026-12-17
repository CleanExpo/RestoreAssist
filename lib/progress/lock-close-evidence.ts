import type { Prisma } from "@prisma/client";

type CloseTarget =
  | { inspectionId: string; owner: { userId: string; workspaceId: string | null } }
  | { inspectionId: string | null; reportId: string };

type LockedJob = { id: string; userId: string; reportId: string | null };

// FOR UPDATE on the job and report also makes new evidence for them wait.
// Keep the parent before its evidence, invoices before payments and the
// progress mirror last. Order each set by id for concurrent multi-row writes.
// Account deletion takes invoices before reports. NOWAIT breaks that cycle
// by refusing the close immediately if a writer already holds a conflicting lock.
export async function lockCloseEvidence(
  tx: Prisma.TransactionClient,
  target: CloseTarget,
  invoiceOwnerIds: string[],
) {
  let { inspectionId } = target;
  let reportId: string | null;
  let jobUserId: string | null = null;
  if ("owner" in target) {
    const [job] = await tx.$queryRaw<Array<{ reportId: string | null }>>`
      SELECT "reportId" FROM "Inspection"
      WHERE id = ${inspectionId} AND "userId" = ${target.owner.userId}
        AND "workspaceId" IS NOT DISTINCT FROM ${target.owner.workspaceId}
      FOR UPDATE NOWAIT`;
    if (!job) return null;
    reportId = job.reportId;
    jobUserId = target.owner.userId;
  } else {
    reportId = target.reportId;
    const [job] = inspectionId
      ? await tx.$queryRaw<LockedJob[]>`SELECT id, "userId", "reportId" FROM "Inspection" WHERE id = ${inspectionId} FOR UPDATE NOWAIT`
      : await tx.$queryRaw<LockedJob[]>`SELECT id, "userId", "reportId" FROM "Inspection" WHERE "reportId" = ${reportId} FOR UPDATE NOWAIT`;
    if (inspectionId && !job) return null;
    // Evidence from a job on another report must never close this claim.
    if (job && job.reportId !== reportId) return { wrongReport: true as const };
    inspectionId = job?.id ?? null;
    jobUserId = job?.userId ?? null;
  }
  if (reportId) {
    await tx.$queryRaw`SELECT id FROM "Report" WHERE id = ${reportId} FOR UPDATE NOWAIT`;
    // An inspection may have linked itself before we locked the report.
    if (!target.inspectionId) {
      const [linked] = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "Inspection" WHERE "reportId" = ${reportId}`;
      if ((linked?.id ?? null) !== inspectionId) return null;
    }
  }
  if (inspectionId) {
    await tx.$queryRaw`SELECT id FROM "WHSIncident" WHERE "inspectionId" = ${inspectionId} ORDER BY id FOR SHARE NOWAIT`;
    await tx.$queryRaw`SELECT id FROM "ScopeVariation" WHERE "inspectionId" = ${inspectionId} ORDER BY id FOR SHARE NOWAIT`;
    await tx.$queryRaw`SELECT id FROM "DryingGoalRecord" WHERE "inspectionId" = ${inspectionId} ORDER BY id FOR SHARE NOWAIT`;
    await tx.$queryRaw`SELECT id FROM "MoistureReading" WHERE "inspectionId" = ${inspectionId} ORDER BY id FOR SHARE NOWAIT`;
  }
  if (reportId) {
    // Block the foreign key check for a new payment as well as invoice edits.
    await tx.$queryRaw`SELECT id FROM "Invoice" WHERE "reportId" = ${reportId} AND "userId" = ANY(${invoiceOwnerIds}) ORDER BY id FOR UPDATE NOWAIT`;
    await tx.$queryRaw`SELECT id FROM "InvoicePayment"
      WHERE "invoiceId" IN (SELECT id FROM "Invoice" WHERE "reportId" = ${reportId} AND "userId" = ANY(${invoiceOwnerIds}))
      ORDER BY id FOR SHARE NOWAIT`;
  }
  await tx.$queryRaw`SELECT id FROM "ClaimProgress"
    WHERE "inspectionId" = ${inspectionId} OR "reportId" = ${reportId}
    ORDER BY id FOR UPDATE NOWAIT`;
  return { wrongReport: false as const, inspectionId, reportId, jobUserId };
}

export function isCloseConflict(error: unknown): boolean {
  const err = error as {
    code?: string;
    message?: string;
    meta?: { code?: string; driverAdapterError?: { cause?: { originalCode?: string } } };
  } | null;
  if (err?.code === "P2034" || err?.code === "P2028") return true;
  const codes = [err?.code, err?.meta?.code, err?.meta?.driverAdapterError?.cause?.originalCode];
  return codes.includes("40P01") || codes.includes("55P03") ||
    /40P01|55P03|deadlock detected|lock timeout|could not obtain lock/i.test(err?.message ?? "");
}
