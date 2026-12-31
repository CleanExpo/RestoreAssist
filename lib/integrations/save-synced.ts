/**
 * Keeps what a sync brought in, the same way for every provider. A detail
 * cleared in the other system is cleared here too, and an open report that
 * still shows the name it was imported with follows that name until it has a
 * client.
 */
import { Prisma } from "@prisma/client";
import { ownRecords } from "@/lib/auth/own-records";
import { holdClientsOfSyncedJobs, sameName } from "@/lib/clients/keep-client-details";
import { STILL_OPEN, TO_BE_COMPLETED } from "@/lib/clients/link-late-client";
import { keepLinkMark, markLinked, readMarks } from "@/lib/integrations/synced-marks";
import { prisma } from "@/lib/prisma";
import type { ExternalClientData, ExternalJobData } from "./base-client";

const TX = { timeout: 15_000 };

/** Whose reports a sync may correct. */
export interface SyncOwner {
  own: Awaited<ReturnType<typeof ownRecords>>;
  workspaceId: string | null;
}

/** How many of a list were kept, and how many could not be. */
export interface Saved {
  saved: number;
  failed: number;
  /** The first reason, for when nothing at all could be kept. */
  error?: unknown;
}

/** Read before the transaction opens: it asks on a connection of its own. */
export async function syncOwner(integrationId: string): Promise<SyncOwner> {
  const { userId, workspaceId } = await prisma.integration.findUniqueOrThrow({
    where: { id: integrationId },
    select: { userId: true, workspaceId: true },
  });
  return { own: await ownRecords(userId), workspaceId };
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
 * One synced customer, held so an import reads either the old details or the
 * new ones, not both. `newer` when what is kept was read after `readFrom`.
 */
export async function holdKeptClient(
  tx: Prisma.TransactionClient,
  integrationId: string,
  externalId: string,
  readFrom: Date,
): Promise<{ name: string | null; newer: boolean }> {
  const [kept] = await tx.$queryRaw<Array<{ name: string; lastSyncedAt: Date }>>(
    Prisma.sql`SELECT "name", "lastSyncedAt" FROM "ExternalClient" WHERE "integrationId" = ${integrationId} AND "externalId" = ${externalId} FOR UPDATE`,
  );
  return { name: kept?.name ?? null, newer: Boolean(kept && kept.lastSyncedAt > readFrom) };
}

/**
 * One synced customer. `readFrom` is when the list they are on began to be
 * read: a slow sync must not put back what a later one has corrected.
 * `contactId` is set only when the sync linked one.
 */
export async function saveSyncedClient(
  tx: Prisma.TransactionClient,
  integrationId: string,
  owner: SyncOwner,
  client: ExternalClientData,
  readFrom: Date,
  contactId?: string,
): Promise<void> {
  const before = await holdKeptClient(tx, integrationId, client.externalId, readFrom);
  if (before.newer) return;
  const details = {
    name: client.name,
    email: client.email ?? null,
    phone: client.phone ?? null,
    address: client.address ?? null,
    rawData: keepLinkMark(client.rawData, null),
    lastSyncedAt: readFrom,
    ...(contactId ? { contactId } : {}),
  };
  await tx.externalClient.upsert({
    where: {
      integrationId_externalId: { integrationId, externalId: client.externalId },
    },
    create: { integrationId, externalId: client.externalId, ...details },
    update: details,
    select: { id: true },
  });
  // Not known until now, so their jobs were imported without a name.
  const last = before.name ?? TO_BE_COMPLETED;
  if (last === client.name) return;
  // Held, so a job being moved to another customer is left out once it has moved.
  const jobs = await tx.$queryRaw<Array<{ claimId: string }>>(
    Prisma.sql`SELECT "claimId" FROM "ExternalJob" WHERE "integrationId" = ${integrationId} AND "clientExternalId" = ${client.externalId} AND "claimId" IS NOT NULL ORDER BY "id" FOR UPDATE`,
  );
  await renameWaitingReports(
    tx,
    owner,
    jobs.map((job) => job.claimId),
    last,
    client.name,
  );
}

/** Synced jobs, saved together. */
export async function saveSyncedJobsIn(
  tx: Prisma.TransactionClient,
  integrationId: string,
  owner: SyncOwner,
  jobs: ExternalJobData[],
  readFrom: Date,
): Promise<void> {
  // First, so a customer's name read below is not one being changed.
  await holdClientsOfSyncedJobs(tx, integrationId, jobs);
  for (const job of jobs) await saveSyncedJob(tx, integrationId, owner, job, readFrom);
}

async function saveSyncedJob(
  tx: Prisma.TransactionClient,
  integrationId: string,
  owner: SyncOwner,
  job: ExternalJobData,
  readFrom: Date,
): Promise<void> {
  const [before] = await tx.$queryRaw<
    Array<{
      claimId: string | null;
      clientExternalId: string | null;
      lastSyncedAt: Date;
      rawData: unknown;
    }>
  >(
    Prisma.sql`SELECT "claimId", "clientExternalId", "lastSyncedAt", "rawData" FROM "ExternalJob" WHERE "integrationId" = ${integrationId} AND "externalId" = ${job.externalId} FOR UPDATE`,
  );
  if (before && before.lastSyncedAt > readFrom) return;
  const clientExternalId = job.clientExternalId ?? null;
  const details = {
    title: job.title,
    status: job.status ?? null,
    // Taken off the job in the other system means it is nobody's now.
    clientExternalId,
    address: job.address ?? null,
    description: job.description ?? null,
    rawData: keepLinkMark(job.rawData, before?.rawData),
    lastSyncedAt: readFrom,
  };
  await tx.externalJob.upsert({
    where: {
      integrationId_externalId: { integrationId, externalId: job.externalId },
    },
    create: { integrationId, externalId: job.externalId, ...details },
    update: details,
    select: { id: true },
  });
  if (!before?.claimId || before.clientExternalId === clientExternalId) return;
  await moveReport(tx, integrationId, owner, {
    reportId: before.claimId,
    linkedTo: readMarks(before.rawData).linkedTo ?? null,
    from: before.clientExternalId,
    to: clientExternalId,
  });
}

/**
 * The job is for somebody else now, so the last customer's name must not stay
 * on its report, nor the client a sync gave it. What a person chose or typed
 * there does.
 */
async function moveReport(
  tx: Prisma.TransactionClient,
  integrationId: string,
  { own, workspaceId }: SyncOwner,
  job: { reportId: string; linkedTo: string | null; from: string | null; to: string | null },
): Promise<void> {
  const report = await tx.report.findFirst({
    where: { id: job.reportId, ...own, workspaceId, ...STILL_OPEN },
    select: { clientId: true, clientName: true, client: { select: { name: true } } },
  });
  if (!report || (report.clientId && report.clientId !== job.linkedTo)) return;

  const ids = [job.from, job.to].flatMap((id) => id ?? []);
  const people = await tx.externalClient.findMany({
    where: { integrationId, externalId: { in: ids } },
    select: { externalId: true, name: true, contactId: true },
    take: ids.length,
  });
  const person = (id: string | null) => people.find(({ externalId }) => externalId === id);
  const given = [TO_BE_COMPLETED, person(job.from)?.name, report.client?.name];
  if (!given.some((name) => name && sameName(name, report.clientName))) return;

  const next = person(job.to);
  const client = next?.contactId
    ? await tx.client.findFirst({
        where: { id: next.contactId, ...own, workspaceId },
        select: { id: true, name: true },
      })
    : null;
  const { count } = await tx.report.updateMany({
    // Somebody else changed or finished it first, and that stands.
    where: {
      id: job.reportId,
      clientId: report.clientId,
      clientName: report.clientName,
      ...STILL_OPEN,
    },
    data: {
      clientId: client?.id ?? null,
      clientName: client?.name ?? next?.name ?? TO_BE_COMPLETED,
    },
  });
  if (count > 0) await markLinked(tx, integrationId, [job.reportId], client?.id ?? null);
}

/** Each record by itself, so one that cannot be kept does not stop the rest. */
export async function saveEach<T extends { externalId: string }>(
  records: T[],
  save: (record: T) => Promise<void>,
): Promise<Saved> {
  const sum: Saved = { saved: 0, failed: 0 };
  for (const record of records) {
    try {
      await save(record);
      sum.saved++;
    } catch (error) {
      sum.failed++;
      sum.error ??= error;
      console.error("[integration-sync] record not saved", {
        externalId: record.externalId,
        error: error instanceof Error ? error.name : "unknown",
      });
    }
  }
  return sum;
}

export async function saveSyncedClients(
  integrationId: string,
  clients: ExternalClientData[],
  readFrom: Date,
): Promise<Saved> {
  const owner = await syncOwner(integrationId);
  return saveEach(clients, (client) =>
    prisma.$transaction(
      (tx) => saveSyncedClient(tx, integrationId, owner, client, readFrom),
      TX,
    ),
  );
}

export async function saveSyncedJobs(
  integrationId: string,
  jobs: ExternalJobData[],
  readFrom: Date,
): Promise<Saved> {
  const owner = await syncOwner(integrationId);
  return saveEach(jobs, (job) =>
    prisma.$transaction(
      (tx) => saveSyncedJobsIn(tx, integrationId, owner, [job], readFrom),
      TX,
    ),
  );
}
