/**
 * Bringing in a customer who is already in RestoreAssist. The details here are
 * what the business keeps, so only the empty ones are filled in.
 */
import { Prisma } from "@prisma/client";

/**
 * Holds the client until the transaction ends, so two synced records with one
 * mailbox cannot both be linked to it. Read who is linked after this. Gives the
 * email it has now, or null when the client was deleted in the meantime. A
 * report can still be saved for the client meanwhile.
 */
export async function lockClient(
  tx: Prisma.TransactionClient,
  id: string,
): Promise<{ email: string } | null> {
  const rows = await tx.$queryRaw<Array<{ email: string }>>(
    Prisma.sql`SELECT "email" FROM "Client" WHERE "id" = ${id} FOR NO KEY UPDATE`,
  );
  return rows[0] ?? null;
}

/** Keeps a synced client's link as it is until the transaction ends. */
export async function holdSyncedClient(
  tx: Prisma.TransactionClient,
  integrationId: string,
  externalId: string,
): Promise<void> {
  await tx.$queryRaw(
    Prisma.sql`SELECT "id" FROM "ExternalClient" WHERE "integrationId" = ${integrationId} AND "externalId" = ${externalId} FOR SHARE`,
  );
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
