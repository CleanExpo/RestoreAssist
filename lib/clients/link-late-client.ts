import type { Prisma } from "@prisma/client";
import { sameName } from "@/lib/clients/keep-client-details";

/** Shown in an imported report until someone fills it in, as AI drafts do. */
export const TO_BE_COMPLETED = "To be completed";

/**
 * Gives a client to a job that was imported before them. The client and the
 * name change together or not at all, so a report never shows one person and
 * belongs to another. A client somebody has already chosen stays, and so does a
 * name they typed: only they know who they meant, so they choose the client.
 */
export async function linkLateClient(
  tx: Prisma.TransactionClient,
  report: Prisma.ReportWhereInput,
  client: { id: string; name: string },
  importedName: string | undefined,
) {
  const waiting = await tx.report.findMany({
    where: { AND: [report, { clientId: null }] },
    select: { id: true, clientName: true },
  });
  for (const { id, clientName } of waiting) {
    const known = [TO_BE_COMPLETED, client.name, ...(importedName ? [importedName] : [])];
    if (clientName.trim() && !known.some((name) => sameName(name, clientName))) continue;
    await tx.report.updateMany({
      // Somebody else changed it first, and their choice stands.
      where: { id, clientId: null, clientName },
      data: { clientId: client.id, clientName: client.name },
    });
  }
}
