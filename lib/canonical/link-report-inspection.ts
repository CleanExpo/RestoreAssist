/**
 * V1 Phase 3 (P3-1) — link inspection ↔ report without address-string joins.
 */

import { ownRecords } from "@/lib/auth/own-records";
import type { Prisma, PrismaClient } from "@prisma/client";

type Tx = Prisma.TransactionClient | PrismaClient;

/**
 * RA-8886: the one rule for "may this caller put this client on a job".
 * A client is linkable only when the caller owns it. The canonical route and
 * `linkInspectionToReport` both call this, so the rule has one owner.
 */
export async function userOwnsClient(
  tx: Tx,
  userId: string,
  clientId: string,
): Promise<boolean> {
  const row = await tx.client.findFirst({
    where: { id: clientId, ...(await ownRecords(userId, tx)) },
    select: { id: true },
  });
  return row !== null;
}

/**
 * Links a job to a report the caller owns.
 *
 * `args.clientId` comes from a request body, so it is checked here, before any
 * write, and a client the caller does not own refuses the whole link
 * (`linked: false`, nothing written). When no client is named the report's own
 * client is copied; that value was validated when the report was created and
 * is not caller-supplied here, so it is not re-checked.
 */
export async function linkInspectionToReport(
  tx: Tx,
  args: {
    inspectionId: string;
    reportId: string;
    userId: string;
    clientId?: string | null;
  },
): Promise<{ linked: boolean }> {
  const own = await ownRecords(args.userId, tx);
  const report = await tx.report.findFirst({
    where: { id: args.reportId, ...own },
    select: { id: true, clientId: true },
  });
  if (!report) return { linked: false };

  // An empty string means "no client named", not a client id.
  const requestedClientId =
    typeof args.clientId === "string" ? args.clientId.trim() : "";
  if (
    requestedClientId &&
    !(await userOwnsClient(tx, args.userId, requestedClientId))
  ) {
    return { linked: false };
  }

  const updated = await tx.inspection.updateMany({
    where: {
      id: args.inspectionId,
      ...own,
      OR: [{ reportId: null }, { reportId: args.reportId }],
    },
    data: {
      reportId: args.reportId,
      clientId: requestedClientId || report.clientId || undefined,
    },
  });
  return { linked: updated.count > 0 };
}
