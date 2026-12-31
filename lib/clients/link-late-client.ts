import { Prisma } from "@prisma/client";
import { sameName } from "@/lib/clients/keep-client-details";

/** Shown in an imported report until someone fills it in, as AI drafts do. */
export const TO_BE_COMPLETED = "To be completed";

/**
 * Reports a sync or an import may still correct. One that was approved,
 * finished or put away says what it said then.
 */
export const STILL_OPEN = {
  status: { in: ["DRAFT", "PENDING"] },
} satisfies Prisma.ReportWhereInput;

/** Keeps a report from being deleted meanwhile. False when it has been. */
export async function lockReport(tx: Prisma.TransactionClient, id: string): Promise<boolean> {
  const rows = await tx.$queryRaw<unknown[]>(
    Prisma.sql`SELECT 1 FROM "Report" WHERE "id" = ${id} FOR NO KEY UPDATE`,
  );
  return rows.length > 0;
}

/**
 * Gives a client to a job that was imported before them. The client and the
 * name change together or not at all, so a report never shows one person and
 * belongs to another. A client somebody has already chosen stays, and so does a
 * name they typed: only they know who they meant, so they choose the client.
 * Gives the reports that have the client now.
 */
export async function linkLateClient(
  tx: Prisma.TransactionClient,
  report: Prisma.ReportWhereInput,
  client: { id: string; name: string },
  importedName: string | undefined,
): Promise<string[]> {
  const waiting = await tx.report.findMany({
    where: { AND: [report, STILL_OPEN, { clientId: null }] },
    select: { id: true, clientName: true },
  });
  const linked: string[] = [];
  for (const { id, clientName } of waiting) {
    const known = [TO_BE_COMPLETED, client.name, ...(importedName ? [importedName] : [])];
    if (clientName.trim() && !known.some((name) => sameName(name, clientName))) continue;
    const { count } = await tx.report.updateMany({
      // Somebody else changed or finished it first, and that stands.
      where: { id, clientId: null, clientName, ...STILL_OPEN },
      data: { clientId: client.id, clientName: client.name },
    });
    if (count > 0) linked.push(id);
  }
  return linked;
}
