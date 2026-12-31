/**
 * Keeps what a sync brought in, the same way for every provider. A detail
 * cleared in the other system is cleared here too, and an open report that
 * still shows the name it was imported with follows that name until it has a
 * client.
 */
import { Prisma } from "@prisma/client";
import { ownRecords } from "@/lib/auth/own-records";
import {
  holdReportsOfSyncedClient,
  lockSyncedClient,
  lockSyncedJob,
} from "@/lib/clients/keep-client-details";
import { STILL_OPEN, TO_BE_COMPLETED } from "@/lib/clients/link-late-client";
import {
  ConnectionChangedError,
  companyOf,
  holdCompany,
  withMarks,
} from "@/lib/integrations/synced-marks";
import { prisma } from "@/lib/prisma";
import type { ExternalClientData, ExternalJobData } from "./base-client";

export const TX = { timeout: 15_000 };

/** Whose reports a sync may correct. */
export interface SyncOwner {
  own: Awaited<ReturnType<typeof ownRecords>>;
  workspaceId: string | null;
  /** The company the connection was for when the sync began. */
  company: string | null;
}

/** How many of a list were kept, and which could not be. */
export interface Saved {
  saved: number;
  failed: string[];
  /** The first reason, for when nothing at all could be kept. */
  error?: unknown;
}

/** Read before the transaction opens: it asks on a connection of its own. */
export async function syncOwner(integrationId: string): Promise<SyncOwner> {
  const connection = await prisma.integration.findUniqueOrThrow({
    where: { id: integrationId },
    select: {
      userId: true,
      workspaceId: true,
      provider: true,
      tenantId: true,
      realmId: true,
      companyId: true,
    },
  });
  return {
    own: await ownRecords(connection.userId),
    workspaceId: connection.workspaceId,
    company: companyOf(connection),
  };
}

/** Open reports of these jobs that nobody has given a client, or another name. */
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
      ...STILL_OPEN,
    },
    data: { clientName: to },
  });
}

/**
 * One synced customer. `readFrom` is when the list they are on began to be
 * read: a slow sync must not put back what a later one has corrected. False
 * when a later one had been. `findContact` gives the client a sync links them
 * to, when it finds one.
 */
export async function saveSyncedClient(
  tx: Prisma.TransactionClient,
  integrationId: string,
  owner: SyncOwner,
  client: ExternalClientData,
  readFrom: Date,
  findContact?: () => Promise<string | null>,
): Promise<boolean> {
  // Also one that is not here yet, so two first readings cannot cross, and a
  // job of theirs being imported is either seen here or finds them here.
  await lockSyncedClient(tx, integrationId, client.externalId);
  const key = { integrationId_externalId: { integrationId, externalId: client.externalId } };
  const before = await tx.externalClient.findUnique({
    where: key,
    select: { name: true, lastSyncedAt: true },
  });
  if (before && before.lastSyncedAt > readFrom) return false;
  const contactId = await findContact?.();
  const details = {
    name: client.name,
    email: client.email ?? null,
    phone: client.phone ?? null,
    address: client.address ?? null,
    rawData: withMarks(client.rawData, { company: owner.company ?? undefined }),
    lastSyncedAt: readFrom,
    ...(contactId ? { contactId } : {}),
  };
  await tx.externalClient.upsert({
    where: key,
    create: { integrationId, externalId: client.externalId, ...details },
    update: details,
    select: { id: true },
  });
  // Not known until now, so their jobs were imported without a name.
  const last = before?.name ?? TO_BE_COMPLETED;
  if (last === client.name) return true;
  await renameWaitingReports(
    tx,
    owner,
    await holdReportsOfSyncedClient(tx, integrationId, client.externalId),
    last,
    client.name,
  );
  return true;
}

/** One synced job. False when a later sync had been. */
export async function saveSyncedJob(
  tx: Prisma.TransactionClient,
  integrationId: string,
  owner: SyncOwner,
  job: ExternalJobData,
  readFrom: Date,
  ours = false,
): Promise<boolean> {
  await lockSyncedJob(tx, integrationId, job.externalId);
  const key = { integrationId_externalId: { integrationId, externalId: job.externalId } };
  const before = await tx.externalJob.findUnique({
    where: key,
    select: { lastSyncedAt: true },
  });
  if (before && before.lastSyncedAt > readFrom) return false;
  // A report made from it is the business's own by now. The job being given to
  // somebody else there does not change whose report it is here.
  const details = {
    title: job.title,
    status: job.status ?? null,
    // Taken off the job in the other system means it is nobody's now.
    clientExternalId: job.clientExternalId ?? null,
    address: job.address ?? null,
    description: job.description ?? null,
    rawData: withMarks(job.rawData, { company: owner.company ?? undefined, ours }),
    lastSyncedAt: readFrom,
  };
  await tx.externalJob.upsert({
    where: key,
    create: { integrationId, externalId: job.externalId, ...details },
    update: details,
    select: { id: true },
  });
  return true;
}

/**
 * Each record by itself, so one that cannot be kept does not stop the rest. A
 * connection that is for another company by now does stop them.
 */
export async function saveEach<T extends { externalId: string }>(
  records: T[],
  save: (record: T) => Promise<boolean>,
): Promise<Saved> {
  const sum: Saved = { saved: 0, failed: [] };
  for (const record of records) {
    try {
      if (await save(record)) sum.saved++;
    } catch (error) {
      if (error instanceof ConnectionChangedError) {
        error.kept = sum;
        throw error;
      }
      sum.failed.push(record.externalId);
      sum.error ??= error;
      console.error("[integration-sync] record not saved", {
        externalId: record.externalId,
        error: error instanceof Error ? error.name : "unknown",
      });
    }
  }
  return sum;
}

/** One record in a transaction that ends if the connection has changed. */
export const saveIn = (
  integrationId: string,
  { company }: SyncOwner,
  save: (tx: Prisma.TransactionClient) => Promise<boolean>,
) =>
  prisma.$transaction(async (tx) => {
    await holdCompany(tx, integrationId, company);
    return save(tx);
  }, TX);

export const saveSyncedClients = (
  integrationId: string,
  owner: SyncOwner,
  clients: ExternalClientData[],
  readFrom: Date,
): Promise<Saved> =>
  saveEach(clients, (client) =>
    saveIn(integrationId, owner, (tx) =>
      saveSyncedClient(tx, integrationId, owner, client, readFrom),
    ),
  );

export const saveSyncedJobs = (
  integrationId: string,
  owner: SyncOwner,
  jobs: ExternalJobData[],
  readFrom: Date,
): Promise<Saved> =>
  saveEach(jobs, (job) =>
    saveIn(integrationId, owner, (tx) => saveSyncedJob(tx, integrationId, owner, job, readFrom)),
  );
