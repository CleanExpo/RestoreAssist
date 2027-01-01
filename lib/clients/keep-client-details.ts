/**
 * Bringing in a customer who is already in RestoreAssist. The details here are
 * what the business keeps, so only the empty ones are filled in.
 */
import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { readConnection } from "@/lib/integrations/connection";
import { importable, type HeldConnection } from "@/lib/integrations/synced-marks";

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

/** An email is the same mailbox with or without capitals. */
export const mailboxOf = (email: string) => email.trim().toLowerCase();

/**
 * Nobody else can bring a client in under this email until the transaction
 * ends. Every place that gives a client an email takes this first.
 */
export async function lockMailbox(
  tx: Pick<Prisma.TransactionClient, "$executeRaw">,
  userId: string,
  email: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`client-email:${userId}:${mailboxOf(email)}`}, 0))`;
}

/**
 * The client with this email, in capitals or not. Nobody else can bring one in
 * under it until the transaction ends, so every place that gives a client an
 * email asks here first.
 */
export async function findClientByEmail(
  tx: Prisma.TransactionClient,
  own: Prisma.ClientWhereInput & { userId: string },
  email: string,
): Promise<{
  id: string;
  workspaceId: string | null;
  email: string;
  name: string;
  phone: string | null;
} | null> {
  const mailbox = mailboxOf(email);
  await lockMailbox(tx, own.userId, email);
  // Ones kept with a space around them, before that was taken off.
  // All of them that `trim` takes off.
  const spaces = [
    ..." \t\n\r\v\f\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a",
    ..."\u2028\u2029\u202f\u205f\u3000\ufeff",
  ];
  // The database would read "_" and "%" in an email as standing for any letters.
  const literal = mailbox.replace(/[\\%_]/g, "\\$&");
  const alike = await tx.client.findMany({
    where: {
      ...own,
      OR: [
        { email: { equals: literal, mode: "insensitive" } },
        ...spaces.flatMap((space) => [
          { email: { contains: `${space}${literal}`, mode: "insensitive" as const } },
          { email: { contains: `${literal}${space}`, mode: "insensitive" as const } },
        ]),
      ],
    },
    select: { id: true, workspaceId: true, email: true, name: true, phone: true },
    orderBy: { createdAt: "asc" },
    take: 50,
  });
  const same = alike.filter((client) => mailboxOf(client.email) === mailbox);
  return same.find((client) => client.email === email) ?? same[0] ?? null;
}

const plainName = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();

/** The same name, whatever the spacing or capitals. */
export const sameName = (a: string, b: string) => plainName(a) === plainName(b);

/** Not a name: left empty, filled in for one that was, or the email itself. */
const isNoName = (name: string, email: string) =>
  /^(|unnamed( \w+)?|unknown|to be completed)$/.test(plainName(name)) ||
  plainName(name) === mailboxOf(email);

/** Somebody here has this mailbox, and may or may not be the person coming in. */
export interface MailboxMatch {
  clientId: string;
  name: string;
  /** Stands for exactly who was compared, so a yes cannot be used for others. */
  proof: string;
}

/**
 * Who this client is, unless it is plainly the person coming in. Two people can
 * share a mailbox, and the second is not the first. The same name with the same
 * mailbox is the same person, so the client's own name and every customer
 * already linked to it must agree. Where a name is missing nobody can tell.
 */
export async function otherPersonWithMailbox(
  tx: Prisma.TransactionClient,
  client: { id: string; name: string; email: string },
  incoming: { integrationId: string; externalId: string; name: string },
): Promise<MailboxMatch | null> {
  const linked = await tx.$queryRaw<Array<{ name: string }>>(
    Prisma.sql`SELECT DISTINCT "name" FROM "ExternalClient" WHERE "contactId" = ${client.id} AND NOT ("integrationId" = ${incoming.integrationId} AND "externalId" = ${incoming.externalId}) ORDER BY "name"`,
  );
  const known = [client.name, ...linked.map(({ name }) => name)];
  const agrees = (name: string) =>
    !isNoName(name, client.email) && sameName(name, incoming.name);
  const other = known.find((name) => !agrees(name));
  if (other === undefined) return null;
  const shown = client.name.trim() || "a customer with no name";
  return {
    clientId: client.id,
    // The name on the client now, and the linked one when that is what differs.
    name: other === client.name || !other.trim() ? shown : `${shown} (also ${other.trim()})`,
    proof: createHash("sha256")
      .update(
        JSON.stringify([
          client.id,
          mailboxOf(client.email),
          known,
          incoming.integrationId,
          incoming.externalId,
          incoming.name,
        ]),
      )
      .digest("base64url"),
  };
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

/** Keeps a synced job as it is, or away while it is not here yet. */
export async function lockSyncedJob(
  tx: Prisma.TransactionClient,
  integrationId: string,
  externalId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`synced-job:${integrationId}:${externalId}`}, 0))`;
  await tx.$queryRaw(
    Prisma.sql`SELECT "id" FROM "ExternalJob" WHERE "integrationId" = ${integrationId} AND "externalId" = ${externalId} FOR NO KEY UPDATE`,
  );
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
 * The reports made from this synced client's jobs, without any the other system
 * no longer has, the last sync could not read, or nobody has read since this was
 * connected: those may be somebody else's. A sync cannot give those jobs to
 * another client until the transaction ends.
 */
export async function holdReportsOfSyncedClient(
  tx: Prisma.TransactionClient,
  integrationId: string,
  clientExternalId: string,
  connection: Pick<HeldConnection, "company" | "config">,
): Promise<string[]> {
  const read = importable({
    company: connection.company,
    connection: readConnection(connection.config),
  });
  const jobs = await tx.$queryRaw<Array<{ claimId: string }>>(
    Prisma.sql`SELECT e."claimId" FROM "ExternalJob" e WHERE "integrationId" = ${integrationId} AND "clientExternalId" = ${clientExternalId} AND "claimId" IS NOT NULL AND ${read} ORDER BY e."id" FOR SHARE`,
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
