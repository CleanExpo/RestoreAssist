/**
 * Keeps what a sync brought in, the same way for every provider. A detail
 * cleared in the other system is cleared here too, and a report that still
 * shows the name it was imported with follows that name until it has a client.
 */
import { Prisma } from "@prisma/client";
import { ownRecords } from "@/lib/auth/own-records";
import { holdClientsOfSyncedJobs } from "@/lib/clients/keep-client-details";
import { TO_BE_COMPLETED } from "@/lib/clients/link-late-client";
import { prisma } from "@/lib/prisma";
import type { ExternalClientData, ExternalJobData } from "./base-client";

const TX = { timeout: 15_000 };

const json = (raw: unknown) => (raw ?? {}) as Prisma.InputJsonValue;

/** Whose reports a sync may correct. */
export interface SyncOwner {
  own: Awaited<ReturnType<typeof ownRecords>>;
  workspaceId: string | null;
}

/** Read before the transaction opens: it asks on a connection of its own. */
export async function syncOwner(integrationId: string): Promise<SyncOwner> {
  const { userId, workspaceId } = await prisma.integration.findUniqueOrThrow({
    where: { id: integrationId },
    select: { userId: true, workspaceId: true },
  });
  return { own: await ownRecords(userId), workspaceId };
}

/** Reports of these jobs that nobody has given a client, or another name. */
async function renameWaitingReports(
  tx: Prisma.TransactionClient,
  { own, workspaceId }: SyncOwner,
  reportIds: string[],
  from: string,
  to: string,
) {
  if (reportIds.length === 0 || from === to) return;
  await tx.report.updateMany({
    where: {
      id: { in: reportIds },
      ...own,
      workspaceId,
      clientId: null,
      clientName: from,
    },
    data: { clientName: to },
  });
}

/** One synced customer. `contactId` is set only when the sync linked one. */
export async function saveSyncedClient(
  tx: Prisma.TransactionClient,
  integrationId: string,
  owner: SyncOwner,
  client: ExternalClientData,
  contactId?: string,
): Promise<void> {
  // Held, so an import reads either the old details or the new ones, not both.
  const [before] = await tx.$queryRaw<Array<{ name: string }>>(
    Prisma.sql`SELECT "name" FROM "ExternalClient" WHERE "integrationId" = ${integrationId} AND "externalId" = ${client.externalId} FOR UPDATE`,
  );
  const details = {
    name: client.name,
    email: client.email ?? null,
    phone: client.phone ?? null,
    address: client.address ?? null,
    rawData: json(client.rawData),
    ...(contactId ? { contactId } : {}),
  };
  await tx.externalClient.upsert({
    where: {
      integrationId_externalId: { integrationId, externalId: client.externalId },
    },
    create: { integrationId, externalId: client.externalId, ...details },
    update: { ...details, lastSyncedAt: new Date() },
    select: { id: true },
  });
  if (!before || before.name === client.name) return;
  // Held, so a job being moved to another customer is left out once it has moved.
  const jobs = await tx.$queryRaw<Array<{ claimId: string }>>(
    Prisma.sql`SELECT "claimId" FROM "ExternalJob" WHERE "integrationId" = ${integrationId} AND "clientExternalId" = ${client.externalId} AND "claimId" IS NOT NULL ORDER BY "id" FOR UPDATE`,
  );
  await renameWaitingReports(
    tx,
    owner,
    jobs.map((job) => job.claimId),
    before.name,
    client.name,
  );
}

/** Synced jobs, saved together. */
export async function saveSyncedJobsIn(
  tx: Prisma.TransactionClient,
  integrationId: string,
  owner: SyncOwner,
  jobs: ExternalJobData[],
): Promise<void> {
  // First, so a customer's name read below is not one being changed.
  await holdClientsOfSyncedJobs(tx, integrationId, jobs);
  for (const job of jobs) await saveSyncedJob(tx, integrationId, owner, job);
}

async function saveSyncedJob(
  tx: Prisma.TransactionClient,
  integrationId: string,
  owner: SyncOwner,
  job: ExternalJobData,
): Promise<void> {
  const [before] = await tx.$queryRaw<
    Array<{ claimId: string | null; clientExternalId: string | null }>
  >(
    Prisma.sql`SELECT "claimId", "clientExternalId" FROM "ExternalJob" WHERE "integrationId" = ${integrationId} AND "externalId" = ${job.externalId} FOR UPDATE`,
  );
  const clientExternalId = job.clientExternalId ?? null;
  const details = {
    title: job.title,
    status: job.status ?? null,
    // Taken off the job in the other system means it is nobody's now.
    clientExternalId,
    address: job.address ?? null,
    description: job.description ?? null,
    rawData: json(job.rawData),
  };
  await tx.externalJob.upsert({
    where: {
      integrationId_externalId: { integrationId, externalId: job.externalId },
    },
    create: { integrationId, externalId: job.externalId, ...details },
    update: { ...details, lastSyncedAt: new Date() },
    select: { id: true },
  });
  // It is for somebody else now, so the last customer's name must not stay.
  if (!before?.claimId || !before.clientExternalId) return;
  if (before.clientExternalId === clientExternalId) return;
  const people = await tx.externalClient.findMany({
    where: {
      integrationId,
      externalId: { in: [before.clientExternalId, ...(clientExternalId ? [clientExternalId] : [])] },
    },
    select: { externalId: true, name: true },
  });
  const nameOf = (id: string | null) =>
    people.find((person) => person.externalId === id)?.name;
  const last = nameOf(before.clientExternalId);
  if (last) {
    await renameWaitingReports(
      tx,
      owner,
      [before.claimId],
      last,
      nameOf(clientExternalId) ?? TO_BE_COMPLETED,
    );
  }
}

/** Each record is saved whole by itself, so one bad one does not undo the rest. */
export async function saveSyncedClients(
  integrationId: string,
  clients: ExternalClientData[],
): Promise<number> {
  const owner = await syncOwner(integrationId);
  for (const client of clients) {
    await prisma.$transaction((tx) => saveSyncedClient(tx, integrationId, owner, client), TX);
  }
  return clients.length;
}

export async function saveSyncedJobs(
  integrationId: string,
  jobs: ExternalJobData[],
): Promise<number> {
  const owner = await syncOwner(integrationId);
  for (const job of jobs) {
    await prisma.$transaction((tx) => saveSyncedJobsIn(tx, integrationId, owner, [job]), TX);
  }
  return jobs.length;
}
