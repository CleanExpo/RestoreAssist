/**
 * Keeps what a sync brought in, the same way for every provider. A detail
 * cleared in the other system is cleared here too, and a report that still
 * shows the name it was imported with follows that name until it has a client.
 */
import { Prisma } from "@prisma/client";
import { ownRecords } from "@/lib/auth/own-records";
import { TO_BE_COMPLETED } from "@/lib/clients/link-late-client";
import { prisma } from "@/lib/prisma";
import type { ExternalClientData, ExternalJobData } from "./base-client";

const TX = { timeout: 15_000 };

const json = (raw: unknown) => (raw ?? {}) as Prisma.InputJsonValue;

/** Reports of these jobs that nobody has given a client, or another name. */
async function renameWaitingReports(
  tx: Prisma.TransactionClient,
  integrationId: string,
  reportIds: string[],
  from: string,
  to: string,
) {
  if (reportIds.length === 0 || from === to) return;
  const integration = await tx.integration.findUniqueOrThrow({
    where: { id: integrationId },
    select: { userId: true, workspaceId: true },
  });
  await tx.report.updateMany({
    where: {
      id: { in: reportIds },
      ...(await ownRecords(integration.userId)),
      workspaceId: integration.workspaceId,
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
  const jobs = await tx.externalJob.findMany({
    where: { integrationId, clientExternalId: client.externalId, claimId: { not: null } },
    select: { claimId: true },
  });
  await renameWaitingReports(
    tx,
    integrationId,
    jobs.flatMap((job) => job.claimId ?? []),
    before.name,
    client.name,
  );
}

/** One synced job. */
export async function saveSyncedJob(
  tx: Prisma.TransactionClient,
  integrationId: string,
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
      integrationId,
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
  for (const client of clients) {
    await prisma.$transaction((tx) => saveSyncedClient(tx, integrationId, client), TX);
  }
  return clients.length;
}

export async function saveSyncedJobs(
  integrationId: string,
  jobs: ExternalJobData[],
): Promise<number> {
  for (const job of jobs) {
    await prisma.$transaction((tx) => saveSyncedJob(tx, integrationId, job), TX);
  }
  return jobs.length;
}
