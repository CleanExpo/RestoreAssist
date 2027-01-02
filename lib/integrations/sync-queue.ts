import { ownRecords } from "@/lib/auth/own-records";
import { prisma } from "@/lib/prisma";
import { IntegrationProvider, Prisma } from "@prisma/client";

/**
 * Invoices waiting to be sent to an accounting system, kept in
 * `InvoiceSyncJob`.
 *
 * NOTHING SENDS THEM. The list is what the health page counts. An invoice goes
 * when a person syncs it (app/api/invoices/[id]/sync), which checks the
 * business's subscription, the invoice's status and its number there, and
 * keeps the answer on the invoice. Anything that is to work through this list
 * must go through those same checks (D-030).
 */

// ─── Types (kept for external callers) ───────────────────────────────────────

export interface SyncJob {
  id: string;
  invoiceId: string;
  provider: IntegrationProvider;
  priority: "HIGH" | "NORMAL" | "LOW";
  status: "PENDING" | "PROCESSING" | "COMPLETED" | "FAILED";
  retryCount: number;
  errorMessage?: string;
  createdAt: Date;
}

// ─── Queue writes ─────────────────────────────────────────────────────────────

const PRIORITY = { HIGH: 2, NORMAL: 1, LOW: 0 };

/**
 * Puts an invoice on the list, once for each system however many ask at the
 * same moment. One that is waiting is moved up when asked for more urgently.
 * One that is over stays over: a change made in the other system is no reason
 * to send our copy back over it. Returns the job's id.
 */
export async function queueInvoiceSync(
  invoiceId: string,
  provider: IntegrationProvider,
  priority: keyof typeof PRIORITY = "NORMAL",
): Promise<string> {
  // Not an upsert: that reads first, so two at once would both try to add it.
  await prisma.invoiceSyncJob.createMany({
    data: [{ invoiceId, provider, priority, status: "PENDING" }],
    skipDuplicates: true,
  });
  const { id } = await prisma.invoiceSyncJob.findUniqueOrThrow({
    where: { invoiceId_provider: { invoiceId, provider } },
    select: { id: true },
  });
  const lower = Object.entries(PRIORITY)
    .filter(([, rank]) => rank < PRIORITY[priority])
    .map(([name]) => name);
  if (lower.length > 0) {
    await prisma.invoiceSyncJob.updateMany({
      where: { id, status: "PENDING", priority: { in: lower } },
      data: { priority },
    });
  }
  return id;
}

// ─── Status / management helpers ──────────────────────────────────────────────

/**
 * Queue statistics for one user's invoices (reads from DB). RA-8423: scoped
 * by Invoice.userId so the metrics endpoint never shows another tenant's
 * job counts. InvoiceSyncJob has no relation to Invoice, hence the raw join.
 */
export async function getSyncQueueStats(userId: string): Promise<{
  total: number;
  pending: number;
  processing: number;
  completed: number;
  failed: number;
}> {
  const rows = await prisma.$queryRaw<
    Array<{ status: string; count: number | bigint }>
  >(Prisma.sql`
    SELECT j."status" AS status, COUNT(*) AS count
    FROM "InvoiceSyncJob" j
    JOIN "Invoice" i ON i."id" = j."invoiceId"
    WHERE i."userId" = ${userId}
    GROUP BY j."status"
  `);

  const byStatus = new Map(rows.map((r) => [r.status, Number(r.count)]));
  const total = rows.reduce((sum, r) => sum + Number(r.count), 0);

  return {
    total,
    pending: byStatus.get("PENDING") ?? 0,
    processing: byStatus.get("PROCESSING") ?? 0,
    completed: byStatus.get("COMPLETED") ?? 0,
    failed: byStatus.get("FAILED") ?? 0,
  };
}

/**
 * RA-8482: resolve a job only if its invoice belongs to `userId`.
 * InvoiceSyncJob has no relation to Invoice, so ownership is checked through
 * Invoice.userId (as in getSyncQueueStats). A job owned by another user and a
 * job that does not exist both come back as null, so a caller cannot tell
 * the two apart and learn that another tenant's job id is real.
 */
async function _findOwnedJob(jobId: string, userId: string) {
  if (!jobId || !userId) return null;
  const job = await prisma.invoiceSyncJob.findUnique({ where: { id: jobId } });
  if (!job) return null;
  const invoice = await prisma.invoice.findFirst({
    where: { id: job.invoiceId, ...(await ownRecords(userId)) },
    select: { id: true },
  });
  return invoice ? job : null;
}

/**
 * Cancel one of `userId`'s PENDING jobs. Returns false when the job is not
 * found, belongs to another user, or is not pending.
 */
export async function cancelJob(
  jobId: string,
  userId: string,
): Promise<boolean> {
  const job = await _findOwnedJob(jobId, userId);
  if (!job) return false;
  const result = await prisma.invoiceSyncJob.updateMany({
    where: { id: job.id, invoiceId: job.invoiceId, status: "PENDING" },
    data: { status: "FAILED", errorMessage: "Cancelled by user" },
  });
  return result.count > 0;
}

/**
 * Retry one of `userId`'s FAILED jobs by resetting it to PENDING. Returns
 * false when the job is not found, belongs to another user, or is not failed.
 */
export async function retryJob(
  jobId: string,
  userId: string,
): Promise<boolean> {
  const job = await _findOwnedJob(jobId, userId);
  if (!job) return false;
  const result = await prisma.invoiceSyncJob.updateMany({
    where: { id: job.id, invoiceId: job.invoiceId, status: "FAILED" },
    data: { status: "PENDING", retryCount: 0, errorMessage: null },
  });
  return result.count > 0;
}

/**
 * Get one of `userId`'s jobs. Returns null when the job is not found or
 * belongs to another user.
 */
export async function getJobStatus(
  jobId: string,
  userId: string,
): Promise<SyncJob | null> {
  const job = await _findOwnedJob(jobId, userId);
  if (!job) return null;

  return {
    id: job.id,
    invoiceId: job.invoiceId,
    provider: job.provider as IntegrationProvider,
    priority: job.priority as "HIGH" | "NORMAL" | "LOW",
    status: job.status as "PENDING" | "PROCESSING" | "COMPLETED" | "FAILED",
    retryCount: job.retryCount,
    errorMessage: job.errorMessage ?? undefined,
    createdAt: job.createdAt,
  };
}
