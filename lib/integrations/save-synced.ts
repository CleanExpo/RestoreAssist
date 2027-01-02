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
  holdSyncedClient,
  lockClient,
  lockSyncedClient,
  lockSyncedJob,
} from "@/lib/clients/keep-client-details";
import { STILL_OPEN, TO_BE_COMPLETED, linkLateClient } from "@/lib/clients/link-late-client";
import {
  SupersededError,
  SyncStoppedError,
  heldConnection,
  holdConnection,
  notImportable,
  withMarks,
  type HeldConnection,
} from "@/lib/integrations/synced-marks";
import { readConnection } from "@/lib/integrations/connection";
import { prisma } from "@/lib/prisma";
import type { ExternalClientData, ExternalJobData } from "./base-client";

export const TX = { timeout: 15_000 };

/** The connection a sync began with, and whose reports it may correct. */
export interface SyncOwner extends HeldConnection {
  own: Awaited<ReturnType<typeof ownRecords>>;
}

/** Whether a record is as this connection last read it, and can be relied on. */
const isCurrent = (
  owner: HeldConnection,
  row: { rawData: unknown; lastSyncedAt: Date },
): boolean =>
  notImportable(row, {
    name: "",
    company: owner.company,
    connection: readConnection(owner.config),
  }) === null;

export type ListType = "CLIENTS" | "JOBS";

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
      config: true,
    },
  });
  return { ...heldConnection(connection), own: await ownRecords(connection.userId) };
}

/** Ends a sync when one that began later has read the whole of its list. */
export async function stopIfSuperseded(
  db: Pick<Prisma.TransactionClient, "integrationSyncLog">,
  integrationId: string,
  syncType: ListType,
  readFrom: Date,
): Promise<void> {
  const newer = await db.integrationSyncLog.findFirst({
    where: {
      integrationId,
      syncType,
      status: { in: ["SUCCESS", "PARTIAL"] },
      startedAt: { gt: readFrom },
    },
    select: { recordsFailed: true },
    orderBy: { startedAt: "desc" },
  });
  if (newer) throw new SupersededError(newer.recordsFailed ?? 0);
}

/** Gives reports that wait for a customer the client that customer is here. */
async function linkWaitingReports(
  tx: Prisma.TransactionClient,
  { own, workspaceId }: SyncOwner,
  reportIds: string[],
  contactId: string,
  names: string[],
) {
  if (reportIds.length === 0 || !(await lockClient(tx, contactId))) return;
  const client = await tx.client.findFirst({
    where: { id: contactId, ...own, workspaceId },
    select: { id: true, name: true },
  });
  if (!client) return;
  for (const name of names) {
    await linkLateClient(tx, { id: { in: reportIds }, ...own, workspaceId }, client, name);
  }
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
 * to, null to take a link off, or undefined to leave it as it is.
 */
export async function saveSyncedClient(
  tx: Prisma.TransactionClient,
  integrationId: string,
  owner: SyncOwner,
  client: ExternalClientData,
  readFrom: Date,
  findContact?: () => Promise<string | null | undefined>,
): Promise<boolean> {
  // Also one that is not here yet, so two first readings cannot cross, and a
  // job of theirs being imported is either seen here or finds them here.
  await lockSyncedClient(tx, integrationId, client.externalId);
  const key = { integrationId_externalId: { integrationId, externalId: client.externalId } };
  const before = await tx.externalClient.findUnique({
    where: key,
    select: { name: true, lastSyncedAt: true, rawData: true },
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
    ...(contactId !== undefined ? { contactId } : {}),
  };
  const kept = await tx.externalClient.upsert({
    where: key,
    create: { integrationId, externalId: client.externalId, ...details },
    update: details,
    select: { contactId: true },
  });
  // Not known until now, so their jobs were imported without a name.
  const last = before?.name ?? TO_BE_COMPLETED;
  const wasAway = before !== null && !isCurrent(owner, before);
  if (last === client.name && !wasAway) return true;
  // The client before the reports, as an import takes them.
  if (kept.contactId) await lockClient(tx, kept.contactId);
  const reports = await holdReportsOfSyncedClient(tx, integrationId, client.externalId, owner);
  await renameWaitingReports(tx, owner, reports, last, client.name);
  // While they were away, a job of theirs was given no name either.
  if (wasAway) await renameWaitingReports(tx, owner, reports, TO_BE_COMPLETED, client.name);
  // While they were away, a job of theirs was given to nobody.
  if (wasAway && kept.contactId) {
    await linkWaitingReports(tx, owner, reports, kept.contactId, [client.name]);
  }
  return true;
}

/**
 * One synced job. False when a later sync had been. `isOurs` says whether
 * RestoreAssist sent it there, asked once nobody can note that meanwhile.
 */
export async function saveSyncedJob(
  tx: Prisma.TransactionClient,
  integrationId: string,
  owner: SyncOwner,
  job: ExternalJobData,
  readFrom: Date,
  isOurs?: (before: { rawData: unknown } | null) => Promise<boolean>,
): Promise<boolean> {
  // Their customer first, as an import takes the two.
  if (job.clientExternalId) await holdSyncedClient(tx, integrationId, job.clientExternalId);
  await lockSyncedJob(tx, integrationId, job.externalId);
  const key = { integrationId_externalId: { integrationId, externalId: job.externalId } };
  const before = await tx.externalJob.findUnique({
    where: key,
    select: { lastSyncedAt: true, rawData: true },
  });
  if (before && before.lastSyncedAt > readFrom) return false;
  const ours = (await isOurs?.(before)) ?? false;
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
  const { claimId } = await tx.externalJob.upsert({
    where: key,
    create: { integrationId, externalId: job.externalId, ...details },
    update: details,
    select: { claimId: true },
  });
  if (!claimId || !job.clientExternalId || ours) return true;
  // Imported before it had a customer, or while it could not be read. One that
  // names somebody already stays with them.
  const customer = await tx.externalClient.findUnique({
    where: {
      integrationId_externalId: { integrationId, externalId: job.clientExternalId },
    },
    select: { name: true, contactId: true, rawData: true, lastSyncedAt: true },
  });
  // One not read since this was connected may be somebody else's by now.
  if (!customer || !isCurrent(owner, customer)) return true;
  if (customer.contactId) {
    await linkWaitingReports(tx, owner, [claimId], customer.contactId, [customer.name]);
  }
  await renameWaitingReports(tx, owner, [claimId], TO_BE_COMPLETED, customer.name);
  return true;
}

/**
 * Each record by itself, so one that cannot be kept does not stop the rest. A
 * connection that has changed, or a later sync, does stop them.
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
      if (error instanceof SyncStoppedError) {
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

/**
 * One record in a transaction that ends if the connection has changed, or a
 * later sync has settled the list.
 */
export const saveIn = (
  integrationId: string,
  owner: SyncOwner,
  list: { type: ListType; readFrom: Date },
  save: (tx: Prisma.TransactionClient) => Promise<boolean>,
) =>
  prisma.$transaction(async (tx) => {
    await holdConnection(tx, integrationId, owner);
    await stopIfSuperseded(tx, integrationId, list.type, list.readFrom);
    return save(tx);
  }, TX);

export const saveSyncedClients = (
  integrationId: string,
  owner: SyncOwner,
  clients: ExternalClientData[],
  readFrom: Date,
): Promise<Saved> =>
  saveEach(clients, (client) =>
    saveIn(integrationId, owner, { type: "CLIENTS", readFrom }, (tx) =>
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
    saveIn(integrationId, owner, { type: "JOBS", readFrom }, (tx) =>
      saveSyncedJob(tx, integrationId, owner, job, readFrom),
    ),
  );
