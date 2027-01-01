/**
 * Durable Zoho outbound queue.
 *
 * A customer or job write enqueues one upsert per (user, entity). The
 * invoice-sync cron drains it, and enqueue also kicks a batch so a live
 * connection does not wait for the hour. Failures retry, then dead-letter.
 * Nothing here is awaited by the request that triggered it.
 */

import { prisma } from "@/lib/prisma";
import {
  selectOAuthIntegration,
  type SelectedOAuthIntegration,
} from "@/lib/services/integrations/select-oauth";
import {
  OWNER_NO_INTEGRATION_ACCESS_MESSAGE,
  ownerMayDispatchIntegrationWork,
} from "@/lib/integrations/subscription-guard";
import { DEFAULT_RETRY_OPTIONS, retryWithExponentialBackoff } from "../retry";
import {
  accountUpsertBody,
  contactUpsertBody,
  dealUpsertBody,
  type RaCustomerPush,
  type RaJobPush,
} from "./map";
import { ZohoClient } from "./client";
import { readConnection } from "../connection";
import { rememberSentDeal } from "./sent-out";

const MAX_ATTEMPTS = 3;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function zohoIdFrom(raw: unknown): string | null {
  if (!isRecord(raw)) return null;
  return typeof raw.zohoId === "string" && raw.zohoId.trim() ? raw.zohoId : null;
}

/**
 * Zoho's id for this customer, company or job. One noted before Zoho was last
 * connected may be from another business, so Zoho finds it by email or name.
 */
async function linkedZohoId(
  connection: SelectedOAuthIntegration,
  externalId: string,
  known?: string | null,
): Promise<string | null> {
  const query = {
    where: { integrationId_externalId: { integrationId: connection.id, externalId } },
    select: { rawData: true, lastSyncedAt: true },
  };
  const link = externalId.startsWith("ra-job:")
    ? await prisma.externalJob.findUnique(query)
    : await prisma.externalClient.findUnique(query);
  const { since, pending } = readConnection(connection.config);
  if (pending || (since && (!link || link.lastSyncedAt < since))) return null;
  return known ?? zohoIdFrom(link?.rawData);
}

export function scheduleZohoCustomerPush(userId: string, customer: RaCustomerPush): void {
  void enqueueZohoCustomer(userId, customer).catch((err) => {
    console.error(
      "[zoho] customer push failed",
      err instanceof Error ? err.message : "error",
    );
  });
}

export function scheduleZohoInspectionPush(inspectionId: string): void {
  void enqueueZohoInspection(inspectionId).catch((err) => {
    console.error(
      "[zoho] job push failed",
      err instanceof Error ? err.message : "error",
    );
  });
}

async function enqueueZohoInspection(inspectionId: string): Promise<void> {
  const inspection = await prisma.inspection.findUnique({
    where: { id: inspectionId },
    select: {
      id: true,
      userId: true,
      inspectionNumber: true,
      propertyAddress: true,
      status: true,
      lossDescription: true,
    },
  });
  if (!inspection) return;
  await enqueueZohoJob(inspection.userId, {
    id: inspection.id,
    number: inspection.inspectionNumber,
    address: inspection.propertyAddress,
    status: inspection.status,
    description: inspection.lossDescription,
  });
}

export function scheduleZohoJobPush(userId: string, job: RaJobPush): void {
  void enqueueZohoJob(userId, job).catch((err) => {
    console.error(
      "[zoho] job push failed",
      err instanceof Error ? err.message : "error",
    );
  });
}

export async function enqueueZohoCustomer(userId: string, customer: RaCustomerPush): Promise<void> {
  const selection = await selectOAuthIntegration({
    prisma,
    userId,
    provider: "ZOHO",
    requireReady: true,
  });
  if (!selection.ok) return;
  const payload = {
    ...customer,
    zohoContactId: await linkedZohoId(
      selection.data,
      `ra-customer:${customer.id}`,
      customer.zohoContactId,
    ),
    zohoAccountId: await linkedZohoId(
      selection.data,
      `ra-account:${customer.id}`,
      customer.zohoAccountId,
    ),
  };
  await prisma.zohoSyncJob.upsert({
    where: { userId_entityType_entityId: { userId, entityType: "CUSTOMER", entityId: customer.id } },
    create: { userId, entityType: "CUSTOMER", entityId: customer.id, payload, status: "PENDING" },
    update: { payload, status: "PENDING", errorMessage: null, retryCount: 0 },
  });
  void processZohoSyncBatch().catch((err) => {
    console.error("[zoho] outbound batch failed", err instanceof Error ? err.message : "error");
  });
}

export async function enqueueZohoJob(userId: string, job: RaJobPush): Promise<void> {
  const selection = await selectOAuthIntegration({
    prisma,
    userId,
    provider: "ZOHO",
    requireReady: true,
  });
  if (!selection.ok) return;
  const payload = {
    ...job,
    zohoDealId: await linkedZohoId(selection.data, `ra-job:${job.id}`, job.zohoDealId),
  };
  await prisma.zohoSyncJob.upsert({
    where: { userId_entityType_entityId: { userId, entityType: "JOB", entityId: job.id } },
    create: { userId, entityType: "JOB", entityId: job.id, payload, status: "PENDING" },
    update: { payload, status: "PENDING", errorMessage: null, retryCount: 0 },
  });
  void processZohoSyncBatch().catch((err) => {
    console.error("[zoho] outbound batch failed", err instanceof Error ? err.message : "error");
  });
}

export async function processZohoSyncBatch(
  maxJobs = 20,
): Promise<{ processed: number; failed: number }> {
  const jobs = await prisma.zohoSyncJob.findMany({
    where: { status: "PENDING" },
    orderBy: { createdAt: "asc" },
    take: maxJobs,
  });
  let processed = 0;
  let failed = 0;
  for (const job of jobs) {
    // D-030: the connection is selected once. The access decision and the
    // Zoho call both use that one row, with no second lookup in between.
    // A connection made during a trial stays CONNECTED after it ends; a
    // refused owner's job is closed as SKIPPED (a later change re-queues it
    // as PENDING), never retried into the dead-letter path that marks the
    // Integration row ERROR, and never left PENDING to block the queue.
    const selection = await selectOAuthIntegration({
      prisma,
      userId: job.userId,
      provider: "ZOHO",
      requireReady: true,
    });
    if (selection.ok && !(await ownerMayDispatchIntegrationWork(selection.data, "Zoho Queue"))) {
      await prisma.zohoSyncJob.updateMany({
        where: { id: job.id, status: "PENDING" },
        data: { status: "SKIPPED", errorMessage: OWNER_NO_INTEGRATION_ACCESS_MESSAGE },
      });
      continue;
    }
    const locked = await prisma.zohoSyncJob.updateMany({
      where: { id: job.id, status: "PENDING" },
      data: { status: "PROCESSING" },
    });
    if (locked.count === 0) continue;
    if (!selection.ok) {
      // No ready connection: never call out. Recorded as a failed delivery.
      await recordZohoJobFailure(job, "No active Zoho connection");
      failed++;
      continue;
    }
    const connection = selection.data;
    try {
      await retryWithExponentialBackoff(
        () => deliverZohoJob(connection, job.entityType, job.payload),
        DEFAULT_RETRY_OPTIONS,
      );
      await prisma.zohoSyncJob.update({
        where: { id: job.id },
        data: { status: "COMPLETED", completedAt: new Date(), errorMessage: null },
      });
      await prisma.integration.updateMany({
        where: { userId: job.userId, provider: "ZOHO", status: { in: ["CONNECTED", "ERROR"] } },
        data: { syncError: null, status: "CONNECTED" },
      });
      processed++;
    } catch (err) {
      const message = err instanceof Error ? err.message : "Zoho upsert failed";
      await recordZohoJobFailure(job, message);
      failed++;
    }
  }
  return { processed, failed };
}

/** A failed delivery: retry later, or dead-letter on the last attempt. */
async function recordZohoJobFailure(
  job: { id: string; userId: string; entityType: string; retryCount: number },
  message: string,
): Promise<void> {
  const retryCount = job.retryCount + 1;
  const dead = retryCount >= MAX_ATTEMPTS;
  await prisma.zohoSyncJob.update({
    where: { id: job.id },
    data: {
      status: dead ? "FAILED" : "PENDING",
      retryCount,
      errorMessage: message.slice(0, 500),
    },
  });
  if (dead) {
    console.error(
      `[DEAD-LETTER] [zoho] job ${job.id} failed after ${retryCount} attempts entity=${job.entityType}`,
    );
    await prisma.integration.updateMany({
      where: { userId: job.userId, provider: "ZOHO", status: { in: ["CONNECTED", "ERROR", "SYNCING"] } },
      data: { status: "ERROR", syncError: message.slice(0, 500) },
    });
  }
}

/**
 * Sends one job through the connection the caller already selected and
 * checked. It never selects a connection itself, so the access decision and
 * the call always use the same row (retries reuse it too).
 */
async function deliverZohoJob(
  connection: SelectedOAuthIntegration,
  entityType: string,
  payload: unknown,
): Promise<void> {
  const client = new ZohoClient(connection.id);
  // It may have waited here while Zoho was connected again.
  const { id: again } = readConnection(connection.config);
  const still = async (externalId: string, known?: string | null) =>
    known && again ? linkedZohoId(connection, externalId, known) : known;
  // What comes back is noted as of now: by then it may be another connection.
  const askedAt = new Date();
  if (entityType === "CUSTOMER") {
    const queued = payload as RaCustomerPush;
    const customer = {
      ...queued,
      zohoContactId: await still(`ra-customer:${queued.id}`, queued.zohoContactId),
      zohoAccountId: await still(`ra-account:${queued.id}`, queued.zohoAccountId),
    };
    const accountBody = accountUpsertBody(customer);
    let zohoAccountId = customer.zohoAccountId ?? null;
    if (accountBody) {
      zohoAccountId = await client.upsertRecord("Accounts", accountBody);
      await rememberExternal(connection.id, "client", `ra-account:${customer.id}`, customer.company || "Account", {
        zohoId: zohoAccountId,
      }, askedAt);
    }
    const contactId = await client.upsertRecord(
      "Contacts",
      contactUpsertBody({ ...customer, zohoAccountId }),
    );
    await rememberExternal(connection.id, "client", `ra-customer:${customer.id}`, customer.name, {
      zohoId: contactId,
    }, askedAt);
    return;
  }
  if (entityType === "JOB") {
    const queued = payload as RaJobPush;
    const job = { ...queued, zohoDealId: await still(`ra-job:${queued.id}`, queued.zohoDealId) };
    const dealId = await client.upsertRecord("Deals", dealUpsertBody(job));
    await prisma.$transaction((tx) => rememberSentDeal(tx, connection.id, job, dealId, askedAt));
    return;
  }
  throw new Error(`Unknown Zoho entity ${entityType}`);
}

async function rememberExternal(
  integrationId: string,
  kind: "client",
  externalId: string,
  name: string,
  rawData: { zohoId: string },
  lastSyncedAt: Date,
): Promise<void> {
  if (kind !== "client") return;
  await prisma.externalClient.upsert({
    where: { integrationId_externalId: { integrationId, externalId } },
    create: { integrationId, externalId, name, rawData, lastSyncedAt },
    update: { name, rawData, lastSyncedAt },
  });
}
