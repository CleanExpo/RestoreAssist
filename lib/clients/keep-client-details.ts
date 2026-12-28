/**
 * Bringing in a customer who is already in RestoreAssist. The details here are
 * what the business keeps, so only the empty ones are filled in.
 */
import { Prisma } from "@prisma/client";

/**
 * Holds the client until the transaction ends, so two synced records with one
 * mailbox cannot both be linked to it. Read who is linked after this. Gives the
 * name and email it has now, or null when the client was deleted in the
 * meantime. A report can still be saved for the client meanwhile.
 */
export async function lockClient(
  tx: Prisma.TransactionClient,
  id: string,
): Promise<{ id: string; name: string; email: string } | null> {
  const rows = await tx.$queryRaw<Array<{ id: string; name: string; email: string }>>(
    Prisma.sql`SELECT "id", "name", "email" FROM "Client" WHERE "id" = ${id} FOR NO KEY UPDATE`,
  );
  return rows[0] ?? null;
}

/**
 * The client with this email, in capitals or not: an email is the same mailbox
 * either way. Nobody else can bring one in under it until the transaction ends.
 */
export async function findClientByEmail(
  tx: Prisma.TransactionClient,
  own: Prisma.ClientWhereInput & { userId: string },
  email: string,
): Promise<{ id: string; workspaceId: string | null; email: string; name: string } | null> {
  const mailbox = email.toLowerCase();
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`client-email:${own.userId}:${mailbox}`}, 0))`;
  // The database would read "_" and "%" in an email as standing for any letters.
  const literal = email.replace(/[\\%_]/g, "\\$&");
  const alike = await tx.client.findMany({
    where: { ...own, email: { equals: literal, mode: "insensitive" } },
    select: { id: true, workspaceId: true, email: true, name: true },
    orderBy: { createdAt: "asc" },
    take: 50,
  });
  const same = alike.filter((client) => client.email.toLowerCase() === mailbox);
  return same.find((client) => client.email === email) ?? same[0] ?? null;
}

/** The same name, whatever the spacing or capitals. */
export const sameName = (a: string, b: string) => {
  const plain = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();
  return plain(a) === plain(b);
};

/**
 * The name of whoever this client already is, when it is not the person coming
 * in. Two people can share a mailbox, and the second is not the first. The same
 * name with the same mailbox is the same person: the name of a customer already
 * linked, or, for a client typed in here, the name on the client itself.
 */
export async function otherPersonWithMailbox(
  tx: Prisma.TransactionClient,
  client: { id: string; name: string },
  incoming: { integrationId: string; externalId: string; name: string },
): Promise<string | null> {
  const linked = await tx.externalClient.findMany({
    where: {
      contactId: client.id,
      NOT: { integrationId: incoming.integrationId, externalId: incoming.externalId },
    },
    select: { name: true },
    take: 50,
  });
  const known = linked.length > 0 ? linked : [client];
  return known.find(({ name }) => !sameName(name, incoming.name))?.name ?? null;
}

const syncedClientKey = (integrationId: string, externalId: string) =>
  `synced-client:${integrationId}:${externalId}`;

/**
 * Keeps a synced client's link as it is until the transaction ends. The named
 * lock also covers one that has not been synced yet, so has no row to hold.
 */
export async function holdSyncedClient(
  tx: Prisma.TransactionClient,
  integrationId: string,
  externalId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${syncedClientKey(integrationId, externalId)}, 0))`;
  await tx.$queryRaw(
    Prisma.sql`SELECT "id" FROM "ExternalClient" WHERE "integrationId" = ${integrationId} AND "externalId" = ${externalId} FOR SHARE`,
  );
}

/**
 * The same for every client these jobs are for, or were for until now. Taken
 * all at once, and before the jobs themselves, so that a sync and an import
 * cannot each hold what the other is waiting for.
 */
export async function holdClientsOfSyncedJobs(
  tx: Prisma.TransactionClient,
  integrationId: string,
  jobs: Array<{ externalId: string; clientExternalId?: string | null }>,
): Promise<void> {
  const before = await tx.externalJob.findMany({
    where: { integrationId, externalId: { in: jobs.map((job) => job.externalId) } },
    select: { clientExternalId: true },
    take: jobs.length,
  });
  const clients = [
    ...new Set([...jobs, ...before].flatMap((job) => job.clientExternalId || [])),
  ].sort();
  for (const externalId of clients) await holdSyncedClient(tx, integrationId, externalId);
}

/**
 * Before linking a synced client: waits for imports of their jobs to be saved.
 */
export async function lockSyncedClient(
  tx: Prisma.TransactionClient,
  integrationId: string,
  externalId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${syncedClientKey(integrationId, externalId)}, 0))`;
  // A sync that corrects their details waits too, or is seen by the next read.
  await tx.$queryRaw(
    Prisma.sql`SELECT "id" FROM "ExternalClient" WHERE "integrationId" = ${integrationId} AND "externalId" = ${externalId} FOR NO KEY UPDATE`,
  );
}

/**
 * The reports made from this synced client's jobs. A sync cannot give any of
 * those jobs to another client until the transaction ends.
 */
export async function holdReportsOfSyncedClient(
  tx: Prisma.TransactionClient,
  integrationId: string,
  clientExternalId: string,
): Promise<string[]> {
  const jobs = await tx.$queryRaw<Array<{ claimId: string }>>(
    Prisma.sql`SELECT "claimId" FROM "ExternalJob" WHERE "integrationId" = ${integrationId} AND "clientExternalId" = ${clientExternalId} AND "claimId" IS NOT NULL ORDER BY "id" FOR SHARE`,
  );
  return jobs.map((job) => job.claimId);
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
