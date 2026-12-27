import type { Prisma } from "@prisma/client";

/** Shown in an imported report until someone fills it in, as AI drafts do. */
export const TO_BE_COMPLETED = "To be completed";

/**
 * Gives a client to a job that was imported before them. A client or a name
 * somebody has already put on the report stays.
 */
export async function linkLateClient(
  tx: Prisma.TransactionClient,
  report: Prisma.ReportWhereInput,
  client: { id: string; name: string },
) {
  const waiting = await tx.report.findMany({
    where: { AND: [report, { clientId: null }] },
    select: { id: true },
  });
  for (const { id } of waiting) {
    const linked = await tx.report.updateMany({
      where: { id, clientId: null },
      data: { clientId: client.id },
    });
    // Somebody else linked it first, and their choice stands.
    if (linked.count === 0) continue;
    await tx.report.updateMany({
      where: { id, clientName: { in: ["", TO_BE_COMPLETED] } },
      data: { clientName: client.name },
    });
  }
}
