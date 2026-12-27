/**
 * Bringing in a customer who is already in RestoreAssist. The details here are
 * what the business keeps, so only the empty ones are filled in.
 */
import { Prisma } from "@prisma/client";

/**
 * Holds the client until the transaction ends, so two synced records with one
 * mailbox cannot both be linked to it. Read who is linked after this. False when
 * the client was deleted in the meantime.
 */
export async function lockClient(
  tx: Prisma.TransactionClient,
  id: string,
): Promise<boolean> {
  const rows = await tx.$queryRaw<unknown[]>(
    Prisma.sql`SELECT "id" FROM "Client" WHERE "id" = ${id} FOR UPDATE`,
  );
  return rows.length > 0;
}

/** Each detail is checked as it is written, so one typed a moment ago stays. */
export async function fillBlankClientDetails(
  tx: Prisma.TransactionClient,
  id: string,
  details: { phone?: string | null; address?: string | null; company?: string | null },
) {
  for (const field of ["phone", "address", "company"] as const) {
    const value = details[field]?.trim();
    if (!value) continue;
    await tx.client.updateMany({
      where: { id, OR: [{ [field]: null }, { [field]: "" }] },
      data: { [field]: value },
    });
  }
}
