/**
 * Durable Zoho outbound queue.
 *
 * A customer or job write enqueues one upsert per (user, entity). The
 * invoice-sync cron drains it, and enqueue also kicks a batch so a live
 * connection does not wait for the hour. Failures retry, then dead-letter.
 * Nothing here is awaited by the request that triggered it.
 */

import { Prisma } from "@prisma/client";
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
import { sameName } from "@/lib/clients/keep-client-details";
import { readConnection } from "../connection";
import { ConnectionChangedError, heldConnection, holdConnection } from "../synced-marks";
import { rememberSentDeal } from "./sent-out";

const MAX_ATTEMPTS = 3;
/** Long enough to be sent. One still being sent after this was cut short. */
const SENDING_MS = 5 * 60_000;
const NOT_THIS_CONNECTION =
  "Zoho was connected again before this was sent, so it was not. Save it again to send it";
const ONLY_THE_COMPANY =
  "Zoho was connected again when only the company had been sent. Save it again to send the customer";
const SENT_BEFORE_IT_CHANGED =
  "This was sent, and Zoho was connected again straight after. Save it again to send it to the new one";

/** Another connection by now, with something of this already in the one before. */
class ChangedAfterSending extends ConnectionChangedError {
  constructor(readonly whole: boolean) {
    super();
  }
}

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
 * A company's is for that company: a customer who changes employer is not a new
 * name for the old one, which others work for too.
 */
async function linkedZohoId(
  connection: SelectedOAuthIntegration,
  externalId: string,
  known?: string | null,
  company?: string | null,
): Promise<string | null> {
  const where = { integrationId_externalId: { integrationId: connection.id, externalId } };
  const link = externalId.startsWith("ra-job:")
    ? await prisma.externalJob.findUnique({ where, select: { rawData: true, lastSyncedAt: true } })
    : await prisma.externalClient.findUnique({
        where,
        select: { rawData: true, lastSyncedAt: true, name: true },
      });
  if (company !== undefined && !(link && "name" in link && sameName(String(link.name), company ?? ""))) {
    return null;
  }
  const { since, pending } = readConnection(connection.config);
  if (pending || (since && (!link || link.lastSyncedAt < since))) return null;
  return known ?? zohoIdFrom(link?.rawData);
}

/** As it was read, with when that was: see `putInLine`. */
type AsOf<T> = T & { updatedAt?: Date };

export function scheduleZohoCustomerPush(userId: string, customer: AsOf<RaCustomerPush>): void {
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
      updatedAt: true,
    },
  });
  if (!inspection) return;
  await enqueueZohoJob(inspection.userId, {
    id: inspection.id,
    number: inspection.inspectionNumber,
    address: inspection.propertyAddress,
    status: inspection.status,
    description: inspection.lossDescription,
    updatedAt: inspection.updatedAt,
  });
}

export function scheduleZohoJobPush(userId: string, job: AsOf<RaJobPush>): void {
  void enqueueZohoJob(userId, job).catch((err) => {
    console.error(
      "[zoho] job push failed",
      err instanceof Error ? err.message : "error",
    );
  });
}

/**
 * Puts a change in line, in place of an earlier one of the same record. `at` is
 * how the record was then: one that took longer to get here does not take the
 * place of a later one.
 */
async function putInLine(
  connection: SelectedOAuthIntegration,
  entityType: "CUSTOMER" | "JOB",
  entityId: string,
  record: object,
  at: Date,
): Promise<void> {
  const { userId } = connection;
  const change = {
    ...record,
    // Tells this change from any other, and where it was to go.
    queued: crypto.randomUUID(),
    connection: readConnection(connection.config).id,
    at: at.getTime(),
  };
  const sending = await prisma.$transaction(async (tx) => {
    const [now] = await tx.$queryRaw<
      Array<{ id: string; status: string; updatedAt: Date; payload: unknown }>
    >(
      Prisma.sql`SELECT "id", "status", "updatedAt", "payload" FROM "ZohoSyncJob"
        WHERE "userId" = ${userId} AND "entityType" = ${entityType} AND "entityId" = ${entityId} FOR UPDATE`,
    );
    const there = isRecord(now?.payload) ? now.payload : {};
    if (
      typeof there.at === "number" &&
      there.at > change.at &&
      there.connection === change.connection
    ) {
      return true;
    }
    if (now?.status === "PROCESSING" && Date.now() - now.updatedAt.getTime() < SENDING_MS) {
      // The older one is on its way, and must not arrive after this one. Whoever
      // sends it sees that it changed, and puts it back in line.
      await tx.zohoSyncJob.update({
        where: { id: now.id },
        data: { payload: { ...change, claim: claimOf(there) }, updatedAt: now.updatedAt },
      });
      return true;
    }
    await tx.zohoSyncJob.upsert({
      where: { userId_entityType_entityId: { userId, entityType, entityId } },
      create: { userId, entityType, entityId, payload: change, status: "PENDING" },
      update: { payload: change, status: "PENDING", errorMessage: null, retryCount: 0 },
    });
    return false;
  });
  if (!sending) startSending();
}

function startSending(): void {
  void processZohoSyncBatch().catch((err) => {
    console.error("[zoho] outbound batch failed", err instanceof Error ? err.message : "error");
  });
}

export async function enqueueZohoCustomer(
  userId: string,
  { updatedAt: at = new Date(), ...customer }: AsOf<RaCustomerPush>,
): Promise<void> {
  const selection = await selectOAuthIntegration({
    prisma,
    userId,
    provider: "ZOHO",
    requireReady: true,
  });
  if (!selection.ok) return;
  await putInLine(selection.data, "CUSTOMER", customer.id, {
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
      customer.company ?? null,
    ),
  }, at);
}

export async function enqueueZohoJob(
  userId: string,
  { updatedAt: at = new Date(), ...job }: AsOf<RaJobPush>,
): Promise<void> {
  const selection = await selectOAuthIntegration({
    prisma,
    userId,
    provider: "ZOHO",
    requireReady: true,
  });
  if (!selection.ok) return;
  await putInLine(selection.data, "JOB", job.id, {
    ...job,
    zohoDealId: await linkedZohoId(selection.data, `ra-job:${job.id}`, job.zohoDealId),
  }, at);
}

/** Who has the sending of a line in hand, noted in it. */
const claimOf = (payload: unknown): string | null =>
  isRecord(payload) && typeof payload.claim === "string" ? payload.claim : null;

type Line = NonNullable<Awaited<ReturnType<typeof prisma.zohoSyncJob.findUnique>>>;

/** Takes a waiting line in hand, as it is at that moment. Null when it is not waiting. */
async function claimLine(id: string): Promise<Line | null> {
  // Each time round somebody has just changed it.
  for (let tries = 0; tries < 5; tries++) {
    const line = await prisma.zohoSyncJob.findUnique({ where: { id } });
    if (!line || line.status !== "PENDING") return null;
    const payload = {
      ...(isRecord(line.payload) ? line.payload : {}),
      claim: crypto.randomUUID(),
    } as Prisma.InputJsonObject;
    const { count } = await prisma.zohoSyncJob.updateMany({
      where: {
        id,
        status: "PENDING",
        payload: { equals: line.payload as Prisma.InputJsonValue },
      },
      data: { status: "PROCESSING", payload },
    });
    if (count > 0) return { ...line, status: "PROCESSING", payload: payload as Prisma.JsonObject };
  }
  return null;
}

/**
 * Ends the sending of this change. False when the record was changed meanwhile:
 * then the newer change goes back in line, unless somebody else has the line in
 * hand by now.
 */
async function settle(
  job: { id: string; payload: Prisma.JsonValue },
  data: Prisma.ZohoSyncJobUpdateManyMutationInput,
): Promise<boolean> {
  const { count } = await prisma.zohoSyncJob.updateMany({
    where: {
      id: job.id,
      status: "PROCESSING",
      payload: { equals: job.payload as Prisma.InputJsonValue },
    },
    data,
  });
  if (count > 0) return true;
  await prisma.zohoSyncJob.updateMany({
    where: {
      id: job.id,
      status: "PROCESSING",
      payload: { path: ["claim"], equals: claimOf(job.payload) ?? "" },
    },
    data: { status: "PENDING", errorMessage: null, retryCount: 0 },
  });
  return false;
}

export async function processZohoSyncBatch(
  maxJobs = 20,
): Promise<{ processed: number; failed: number }> {
  let changed = false;
  // Whoever was sending these stopped before the end of it.
  await prisma.zohoSyncJob.updateMany({
    where: { status: "PROCESSING", updatedAt: { lt: new Date(Date.now() - SENDING_MS) } },
    data: { status: "PENDING" },
  });
  const waiting = await prisma.zohoSyncJob.findMany({
    where: { status: "PENDING" },
    orderBy: { createdAt: "asc" },
    take: maxJobs,
  });
  let processed = 0;
  let failed = 0;
  // A line is looked at once more when Zoho was connected between the two looks.
  const lines = waiting.map((line) => ({ ...line, again: false }));
  for (const { id, userId, again } of lines) {
    // D-030: the connection is selected once. The access decision and the
    // Zoho call both use that one row, with no second lookup in between.
    // A connection made during a trial stays CONNECTED after it ends; a
    // refused owner's job is closed as SKIPPED (a later change re-queues it
    // as PENDING), never retried into the dead-letter path that marks the
    // Integration row ERROR, and never left PENDING to block the queue.
    const selection = await selectOAuthIntegration({
      prisma,
      userId,
      provider: "ZOHO",
      requireReady: true,
    });
    if (selection.ok && !(await ownerMayDispatchIntegrationWork(selection.data, "Zoho Queue"))) {
      await prisma.zohoSyncJob.updateMany({
        where: { id, status: "PENDING" },
        data: { status: "SKIPPED", errorMessage: OWNER_NO_INTEGRATION_ACCESS_MESSAGE },
      });
      continue;
    }
    // As it is now: it may have been changed since the line was read.
    const job = await claimLine(id);
    if (!job) continue;
    if (!selection.ok) {
      // No ready connection: never call out. Recorded as a failed delivery.
      if (!(await recordZohoJobFailure(job, "No active Zoho connection"))) changed = true;
      failed++;
      continue;
    }
    const connection = selection.data;
    const skip = async (why = NOT_THIS_CONNECTION) => {
      if (await settle(job, { status: "SKIPPED", errorMessage: why })) await tellSkipped(job, why);
      else changed = true;
    };
    // One put in line before this was noted is for a connection from before it.
    const meant = (isRecord(job.payload) ? job.payload.connection : null) ?? null;
    if (meant !== readConnection(connection.config).id) {
      const now = again ? null : await currentConfig(connection.id);
      if (now !== null && now !== connection.config) {
        // It may well be for the one connected since.
        if (await settle(job, { status: "PENDING" })) lines.push({ ...job, again: true });
        else changed = true;
      } else {
        await skip();
      }
      continue;
    }
    try {
      await retryWithExponentialBackoff(
        () => deliverZohoJob(connection, job.entityType, job.payload),
        DEFAULT_RETRY_OPTIONS,
      );
      const done = { status: "COMPLETED", completedAt: new Date(), errorMessage: null };
      if (!(await settle(job, done))) changed = true;
      await prisma.integration.updateMany({
        where: {
          id: connection.id,
          config: connection.config,
          status: { in: ["CONNECTED", "ERROR"] },
        },
        data: { syncError: null, status: "CONNECTED" },
      });
      processed++;
    } catch (err) {
      if (err instanceof ChangedAfterSending && err.whole) {
        const sent = { completedAt: new Date(), errorMessage: SENT_BEFORE_IT_CHANGED };
        if (!(await settle(job, { status: "COMPLETED", ...sent }))) changed = true;
        processed++;
        continue;
      }
      if (err instanceof ConnectionChangedError) {
        await skip(err instanceof ChangedAfterSending ? ONLY_THE_COMPANY : undefined);
        continue;
      }
      const message = err instanceof Error ? err.message : "Zoho upsert failed";
      if (!(await recordZohoJobFailure(job, message, connection))) changed = true;
      failed++;
    }
  }
  if (changed) startSending();
  return { processed, failed };
}

async function currentConfig(integrationId: string): Promise<string | null> {
  const row = await prisma.integration.findUnique({
    where: { id: integrationId },
    select: { config: true },
  });
  return row?.config ?? null;
}

/** Says on the sync errors page what did not reach the Zoho that is connected. */
async function tellSkipped(job: Line, why: string): Promise<void> {
  const integration = await prisma.integration.findFirst({
    where: { userId: job.userId, provider: "ZOHO", status: { not: "DISCONNECTED" } },
    select: { id: true },
    orderBy: { updatedAt: "desc" },
  });
  if (!integration) return;
  const record = isRecord(job.payload) ? job.payload : {};
  const what = [record.name, record.number, record.address].find(
    (said) => typeof said === "string" && said.trim(),
  );
  await prisma.integrationSyncLog.create({
    data: {
      integrationId: integration.id,
      syncType: job.entityType === "JOB" ? "JOBS" : "CLIENTS",
      status: "FAILED",
      recordsProcessed: 0,
      recordsFailed: 1,
      errorMessage: `${what ? `${what}: ` : ""}${why}`.slice(0, 500),
      completedAt: new Date(),
    },
    select: { id: true },
  });
}

/**
 * A failed delivery: retry later, or dead-letter on the last attempt. False when
 * the record was changed meanwhile, so that change is what is sent next.
 */
async function recordZohoJobFailure(
  job: {
    id: string;
    userId: string;
    entityType: string;
    retryCount: number;
    payload: Prisma.JsonValue;
  },
  message: string,
  connection?: SelectedOAuthIntegration,
): Promise<boolean> {
  const retryCount = job.retryCount + 1;
  const dead = retryCount >= MAX_ATTEMPTS;
  const settled = await settle(job, {
    status: dead ? "FAILED" : "PENDING",
    retryCount,
    errorMessage: message.slice(0, 500),
  });
  if (!settled) return false;
  if (dead) {
    console.error(
      `[DEAD-LETTER] [zoho] job ${job.id} failed after ${retryCount} attempts entity=${job.entityType}`,
    );
    // With none ready there was none it failed on. One made since is not it.
    if (!connection) return true;
    await prisma.integration.updateMany({
      where: {
        id: connection.id,
        config: connection.config,
        status: { in: ["CONNECTED", "ERROR", "SYNCING"] },
      },
      data: { status: "ERROR", syncError: message.slice(0, 500) },
    });
  }
  return true;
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
  // Every call, and what is noted of it, is for this one connection.
  const client = new ZohoClient(connection.id).forConnection(connection.config);
  const remember = (note: (tx: Prisma.TransactionClient) => Promise<unknown>, whole = true) =>
    prisma
      .$transaction(async (tx) => {
        await holdConnection(tx, connection.id, heldConnection(connection));
        await note(tx);
      })
      .catch((error) => {
        // Zoho has it by now.
        throw error instanceof ConnectionChangedError ? new ChangedAfterSending(whole) : error;
      });
  // What comes back is noted as of now: by then it may be another connection.
  const askedAt = new Date();
  if (entityType === "CUSTOMER") {
    const queued = payload as RaCustomerPush;
    const customer = {
      ...queued,
      // As noted by now: one sent while this waited has its number already.
      zohoContactId: await linkedZohoId(
        connection,
        `ra-customer:${queued.id}`,
        queued.zohoContactId,
      ),
      zohoAccountId: await linkedZohoId(
        connection,
        `ra-account:${queued.id}`,
        queued.zohoAccountId,
        queued.company ?? null,
      ),
    };
    const accountBody = accountUpsertBody(customer);
    let zohoAccountId = customer.zohoAccountId ?? null;
    if (accountBody) {
      const zohoId = await client.upsertRecord("Accounts", accountBody);
      zohoAccountId = zohoId;
      await remember((tx) =>
        rememberExternal(tx, connection.id, `ra-account:${customer.id}`, customer.company || "Account", zohoId, askedAt),
        false,
      );
    }
    const contactId = await client
      .upsertRecord("Contacts", contactUpsertBody({ ...customer, zohoAccountId }))
      .catch((error) => {
        throw error instanceof ConnectionChangedError && accountBody
          ? new ChangedAfterSending(false)
          : error;
      });
    await remember((tx) =>
      rememberExternal(tx, connection.id, `ra-customer:${customer.id}`, customer.name, contactId, askedAt),
    );
    return;
  }
  if (entityType === "JOB") {
    const queued = payload as RaJobPush;
    const job = {
      ...queued,
      zohoDealId: await linkedZohoId(connection, `ra-job:${queued.id}`, queued.zohoDealId),
    };
    const dealId = await client.upsertRecord("Deals", dealUpsertBody(job));
    await remember((tx) => rememberSentDeal(tx, connection.id, job, dealId, askedAt));
    return;
  }
  throw new Error(`Unknown Zoho entity ${entityType}`);
}

async function rememberExternal(
  tx: Prisma.TransactionClient,
  integrationId: string,
  externalId: string,
  name: string,
  zohoId: string,
  lastSyncedAt: Date,
): Promise<void> {
  const rawData = { zohoId };
  await tx.externalClient.upsert({
    where: { integrationId_externalId: { integrationId, externalId } },
    create: { integrationId, externalId, name, rawData, lastSyncedAt },
    update: { name, rawData, lastSyncedAt },
  });
}
