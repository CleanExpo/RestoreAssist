/**
 * V1 Phase 3 (P3-1) — link inspection ↔ report without address-string joins.
 */

import type { Prisma, PrismaClient } from "@prisma/client";

type Tx = Prisma.TransactionClient | PrismaClient;

/** Never carry SMS consent across a change of client, including a clear. */
export async function inspectionClientChange(
  tx: Tx,
  id: string,
  userId: string,
  clientId: string | null | undefined,
) {
  if (clientId === undefined) return {};
  const current = await tx.inspection.findFirst({
    where: { id, userId },
    select: { clientId: true },
  });
  return current?.clientId === clientId ? {} : { clientId, smsUpdatesEnabled: false, smsConsentMobile: null };
}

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
    where: { id: clientId, userId },
    select: { id: true },
  });
  return row !== null;
}

/**
 * Links a job to a report the caller owns.
 *
 * `args.clientId` comes from a request body, so it is checked here, before any
 * write, and a client the caller does not own refuses the whole link
 * (`linked: false`, nothing written). Explicit null clears the link. Otherwise, when no client
 * is named the report's own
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
  const report = await tx.report.findFirst({
    where: { id: args.reportId, userId: args.userId },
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

  const clientId = args.clientId === null ? null : requestedClientId || report.clientId || undefined;
  const updated = await tx.inspection.updateMany({
    where: {
      id: args.inspectionId,
      userId: args.userId,
      OR: [{ reportId: null }, { reportId: args.reportId }],
    },
    data: {
      reportId: args.reportId,
      ...(await inspectionClientChange(tx, args.inspectionId, args.userId, clientId)),
    },
  });
  return { linked: updated.count > 0 };
}
