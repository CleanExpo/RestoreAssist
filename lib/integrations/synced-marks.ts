/**
 * What RestoreAssist itself notes on a synced record, kept in the stored
 * answer under a key no provider uses, and never sent to a page.
 */
import { Prisma } from "@prisma/client";
import { TO_BE_COMPLETED } from "@/lib/clients/link-late-client";
import { readConnection, type Connection } from "./connection";

const MARKS = "_restoreAssist";

export interface SyncedMarks {
  /** A complete list from the other system no longer had it. */
  gone?: boolean;
  /** It was read again and could not be kept, so this is not what it says now. */
  stale?: boolean;
  /** RestoreAssist sent it there. It is in here already. */
  ours?: boolean;
  /** The company it was read from, where the provider names one. */
  company?: string;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

export function readMarks(rawData: unknown): SyncedMarks {
  const marks = isObject(rawData) ? rawData[MARKS] : null;
  if (!isObject(marks)) return {};
  return {
    gone: marks.gone === true,
    stale: marks.stale === true,
    ours: marks.ours === true,
    ...(typeof marks.company === "string" ? { company: marks.company } : {}),
  };
}

/** Where records are imported from: the connection as it is now. */
export interface ImportSource {
  name: string;
  company: string | null;
  connection: Connection;
}

interface SyncedRow {
  rawData: unknown;
  lastSyncedAt: Date;
}

/** What there is to say against one that an earlier connection read, or null. */
function notFromHere(row: SyncedRow, { name, company, connection }: ImportSource): string | null {
  const marks = readMarks(row.rawData);
  return connection.pending ||
    (connection.since && row.lastSyncedAt < connection.since) ||
    (company !== null && marks.company !== undefined && marks.company !== company)
    ? `Not synced since ${name} was last connected. Sync, then retry`
    : null;
}

/** Why this one is not to be imported, or null when it may be. */
export function notImportable(row: SyncedRow, source: ImportSource): string | null {
  const { name } = source;
  const marks = readMarks(row.rawData);
  if (marks.gone) return `No longer in ${name}, so it was not imported. Sync again if it should be`;
  if (marks.stale) return `It changed in ${name} and the last sync could not read it. Sync again, then retry`;
  if (marks.ours) return "RestoreAssist sent this one there, so it is here already";
  return notFromHere(row, source);
}

/**
 * Why a job cannot be imported because of its customer, or null when it can.
 * One this connection no longer has does not stop it: it is given to nobody.
 */
export const customerProblem = (customer: SyncedRow, source: ImportSource): string | null =>
  readMarks(customer.rawData).gone
    ? notFromHere(customer, source)
    : notImportable(customer, source);

/** A fresh answer, with only the marks that are true of it now. */
export function withMarks(
  rawData: Record<string, unknown> | undefined,
  marks: SyncedMarks,
): Prisma.InputJsonValue {
  const fresh = Object.fromEntries(
    Object.entries(rawData ?? {}).filter(([key]) => key !== MARKS),
  );
  const kept = Object.fromEntries(Object.entries(marks).filter(([, value]) => value));
  return {
    ...fresh,
    ...(Object.keys(kept).length > 0 ? { [MARKS]: kept } : {}),
  } as Prisma.InputJsonValue;
}

/** Kept from a company this connection is not for at the moment. */
const AWAY = "ra-away:";

/** Records that did not come in from the company that is connected. */
const NOT_FROM_HERE = ["ra-account:", "ra-customer:", "ra-job:", AWAY];

export const isSentOut = (externalId: string) =>
  NOT_FROM_HERE.some((prefix) => externalId.startsWith(prefix));

export const cameIn = {
  NOT: { OR: NOT_FROM_HERE.map((prefix) => ({ externalId: { startsWith: prefix } })) },
};

const cameInSql = Prisma.sql`NOT (${Prisma.join(
  NOT_FROM_HERE.map((prefix) => Prisma.sql`starts_with(e."externalId", ${prefix})`),
  " OR ",
)})`;

/** No mark that keeps it from being used, of the row called `e`. */
const unmarked = Prisma.sql`NOT ('true' IN (${Prisma.join(
  ["gone", "stale", "ours"].map((mark) => Prisma.sql`COALESCE(e."rawData"->${MARKS}->>${mark}, '')`),
)}))`;

/** The same questions as `cameIn` and `notImportable` in SQL, of the row called `e`. */
export const importable = ({ company, connection }: Omit<ImportSource, "name">) => Prisma.sql`${cameInSql}
  AND ${unmarked}
  ${connection.pending ? Prisma.sql`AND false` : Prisma.empty}
  ${connection.since ? Prisma.sql`AND e."lastSyncedAt" >= ${connection.since}` : Prisma.empty}
  ${company === null ? Prisma.empty : Prisma.sql`AND COALESCE(e."rawData"->${MARKS}->>'company', ${company}) = ${company}`}`;

const withMark = (mark: Prisma.Sql) =>
  Prisma.sql`(CASE WHEN jsonb_typeof("rawData") = 'object' THEN "rawData" ELSE '{}'::jsonb END)
    || jsonb_build_object(${MARKS}::text, COALESCE("rawData"->${MARKS}, '{}'::jsonb) || ${mark})`;

/** The database holds no id with a zero byte, and fails when asked about one. */
const storable = (ids: string[]) => ids.filter((id) => !id.includes("\0"));

const TABLE = {
  clients: Prisma.sql`"ExternalClient"`,
  jobs: Prisma.sql`"ExternalJob"`,
};

/** What is kept from before `readFrom` and is not `listed`, of the row called `e`. */
const unlisted = (integrationId: string, listed: string[], readFrom: Date, kinds: string[]) =>
  Prisma.sql`e."integrationId" = ${integrationId} AND e."lastSyncedAt" < ${readFrom}
        AND NOT (e."externalId" = ANY(${storable(listed)}::text[])) AND ${cameInSql}
        AND (${Prisma.join(kinds.map((kind) => Prisma.sql`starts_with(e."externalId", ${kind})`), " OR ")})`;

/** What a list would take for gone that was not before, as `table id`. */
export async function newlyMissing(
  db: Pick<Prisma.TransactionClient, "$queryRaw">,
  covers: Array<{ table: keyof typeof TABLE; kinds?: string[] }>,
  integrationId: string,
  listed: string[],
  readFrom: Date,
): Promise<Set<string>> {
  const missing = new Set<string>();
  for (const { table, kinds = [""] } of covers) {
    const rows = await db.$queryRaw<Array<{ externalId: string }>>(
      Prisma.sql`SELECT e."externalId" FROM ${TABLE[table]} e
        WHERE ${unlisted(integrationId, listed, readFrom, kinds)}
          AND COALESCE(e."rawData"->${MARKS}->>'gone', '') <> 'true'`,
    );
    for (const { externalId } of rows) missing.add(`${table} ${externalId}`);
  }
  return missing;
}

/**
 * Notes what a complete list no longer had. Only ever after the whole list was
 * read. One saved since the reading began, such as by a webhook, is left alone,
 * and a slower sync that began earlier cannot bring one back.
 * `kinds` are the id prefixes the list covers, when a provider has several.
 */
export async function markGone(
  db: Pick<Prisma.TransactionClient, "$executeRaw">,
  table: keyof typeof TABLE,
  integrationId: string,
  listed: string[],
  readFrom: Date,
  kinds: string[] = [""],
): Promise<void> {
  await db.$executeRaw(
    Prisma.sql`UPDATE ${TABLE[table]} e SET "lastSyncedAt" = ${readFrom}, "rawData" = ${withMark(Prisma.sql`'{"gone": true}'::jsonb`)}
      WHERE ${unlisted(integrationId, listed, readFrom, kinds)}`,
  );
}

/** Notes that RestoreAssist sent this job there. */
export async function markOurs(
  db: Pick<Prisma.TransactionClient, "$executeRaw">,
  integrationId: string,
  externalId: string,
): Promise<void> {
  await db.$executeRaw(
    Prisma.sql`UPDATE "ExternalJob" SET "rawData" = ${withMark(Prisma.sql`'{"ours": true}'::jsonb`)}
      WHERE "integrationId" = ${integrationId} AND "externalId" = ${externalId}`,
  );
}

/**
 * Notes what was read but could not be kept, so its old details are not used.
 * It was there, so it is not gone, and an older sync has no say in it now.
 */
export async function markStale(
  db: Pick<Prisma.TransactionClient, "$executeRaw">,
  table: keyof typeof TABLE,
  integrationId: string,
  unread: string[],
  readFrom: Date,
): Promise<void> {
  if (unread.length === 0) return;
  await db.$executeRaw(
    Prisma.sql`UPDATE ${TABLE[table]} e SET "lastSyncedAt" = ${readFrom}, "rawData" = ${withMark(Prisma.sql`'{"stale": true, "gone": false}'::jsonb`)}
      WHERE e."integrationId" = ${integrationId} AND e."lastSyncedAt" < ${readFrom}
        AND e."externalId" = ANY(${storable(unread)}::text[])`,
  );
}

/**
 * Notes customers that were on the list and have never been kept, so a job of
 * theirs waits for them instead of coming in for nobody.
 */
export async function noteUnreadClients(
  db: Pick<Prisma.TransactionClient, "externalClient">,
  { integrationId, company }: { integrationId: string; company: string | null },
  unread: string[],
  readFrom: Date,
): Promise<void> {
  if (unread.length === 0) return;
  await db.externalClient.createMany({
    data: storable(unread).map((externalId) => ({
      integrationId,
      externalId,
      name: TO_BE_COMPLETED,
      rawData: withMarks({}, { stale: true, company: company ?? undefined }),
      lastSyncedAt: readFrom,
    })),
    skipDuplicates: true,
  });
}

/** A sync that must keep nothing more. */
export class SyncStoppedError extends Error {
  /** How far it had come. */
  kept?: { saved: number; failed: string[] };
}

/** Disconnected, or connected again, so nothing more is kept for it. */
export class ConnectionChangedError extends SyncStoppedError {
  /** Trying again cannot help: see `isRetryableError`. */
  readonly status = 409;
  constructor() {
    super("The connection changed while this was running. Nothing more was saved. Try again");
  }
}

/** One that began later has read the whole list. This one is the older. */
export class SupersededError extends SyncStoppedError {
  /** `unsaved` is how many records the later one could not keep. */
  constructor(readonly unsaved = 0) {
    super("A later sync has read the whole list");
  }
}

/** The company a connection is for. Zoho gives only a region, which is not one. */
export const companyOf = (connection: {
  provider: string;
  tenantId?: string | null;
  realmId?: string | null;
  companyId?: string | null;
}): string | null =>
  connection.provider === "ZOHO"
    ? null
    : (connection.realmId ?? connection.tenantId ?? connection.companyId ?? null);

/** The connection a sync or an import began with. */
export interface HeldConnection {
  company: string | null;
  /** `Integration.config`, which says when it was connected. */
  config: string | null;
  userId: string;
  workspaceId: string | null;
}

export function importSourceOf(
  integration: Parameters<typeof companyOf>[0] & { config?: string | null; status?: string },
  name: string,
): ImportSource {
  const connection = readConnection(integration.config);
  return {
    name,
    company: companyOf(integration),
    // One disconnected before this was noted does not say so itself.
    connection: { ...connection, pending: connection.pending || integration.status === "DISCONNECTED" },
  };
}

export const heldConnection = (row: {
  provider: string;
  tenantId?: string | null;
  realmId?: string | null;
  companyId?: string | null;
  config?: string | null;
  userId: string;
  workspaceId?: string | null;
}): HeldConnection => ({
  company: companyOf(row),
  config: row.config ?? null,
  userId: row.userId,
  workspaceId: row.workspaceId ?? null,
});

/**
 * Keeps the connection as it is until the transaction ends. Saving and
 * importing share it. The end of a sync has it alone, so each record is either
 * in before the list is settled or finds that it has been.
 */
export async function holdConnection(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  integrationId: string,
  began: HeldConnection,
  alone = false,
): Promise<void> {
  const [now] = await tx.$queryRaw<
    Array<Parameters<typeof heldConnection>[0] & { status: string }>
  >(
    Prisma.sql`SELECT "provider"::text, "status"::text, "tenantId", "realmId", "companyId", "config", "userId", "workspaceId"
      FROM "Integration" WHERE "id" = ${integrationId} ${alone ? Prisma.sql`FOR NO KEY UPDATE` : Prisma.sql`FOR SHARE`}`,
  );
  if (!now || now.status === "DISCONNECTED" || readConnection(now.config).pending) {
    throw new ConnectionChangedError();
  }
  const held = heldConnection(now);
  if ((Object.keys(held) as Array<keyof HeldConnection>).some((key) => held[key] !== began[key])) {
    throw new ConnectionChangedError();
  }
}

/**
 * Notes whose records these are, for those kept before that was noted. Asked
 * before the connection is taken off this company.
 */
export async function nameCompany(
  tx: Pick<Prisma.TransactionClient, "$executeRaw">,
  integrationId: string,
  company: string | null,
): Promise<void> {
  if (company === null) return;
  for (const table of [TABLE.clients, TABLE.jobs]) {
    await tx.$executeRaw(
      Prisma.sql`UPDATE ${table} SET "rawData" = ${withMark(Prisma.sql`jsonb_build_object('company', ${company}::text)`)}
        WHERE "integrationId" = ${integrationId} AND "rawData"->${MARKS}->>'company' IS NULL`,
    );
  }
}

/**
 * Two companies can use the same record numbers. What was read from another
 * company is put away under that company's name, with its links, and what was
 * read from this one earlier is brought back.
 */
export async function settleCompany(
  tx: Pick<Prisma.TransactionClient, "$executeRaw">,
  integrationId: string,
  company: string | null,
): Promise<void> {
  if (company === null) return;
  const mine = `${AWAY}${company}:`;
  const other = Prisma.sql`e."rawData"->${MARKS}->>'company'`;
  for (const table of [TABLE.clients, TABLE.jobs]) {
    const customer = (value: Prisma.Sql) =>
      table === TABLE.jobs ? Prisma.sql`, "clientExternalId" = ${value}` : Prisma.empty;
    await tx.$executeRaw(
      Prisma.sql`UPDATE ${table} e SET "externalId" = ${AWAY}::text || (${other}) || ':' || e."externalId"
          ${customer(Prisma.sql`${AWAY}::text || (${other}) || ':' || e."clientExternalId"`)}
        WHERE e."integrationId" = ${integrationId} AND ${other} IS NOT NULL AND ${other} <> ${company}
          AND NOT starts_with(e."externalId", ${AWAY})`,
    );
    await tx.$executeRaw(
      Prisma.sql`UPDATE ${table} e SET "externalId" = substr(e."externalId", length(${mine}) + 1)
          ${customer(Prisma.sql`CASE WHEN starts_with(e."clientExternalId", ${mine}) THEN substr(e."clientExternalId", length(${mine}) + 1) ELSE e."clientExternalId" END`)}
        WHERE e."integrationId" = ${integrationId} AND starts_with(e."externalId", ${mine})
          AND NOT EXISTS (SELECT 1 FROM ${table} o WHERE o."integrationId" = e."integrationId"
            AND o."externalId" = substr(e."externalId", length(${mine}) + 1))`,
    );
  }
}

/**
 * Puts away records nobody can say the company of, before another is connected:
 * they were kept before that was noted. Only where companies share numbers.
 */
async function putAwayUnnamed(
  tx: Pick<Prisma.TransactionClient, "$executeRaw">,
  integrationId: string,
): Promise<void> {
  for (const table of [TABLE.clients, TABLE.jobs]) {
    const customer =
      table === TABLE.jobs
        ? Prisma.sql`, "clientExternalId" = ${`${AWAY}unknown:`}::text || e."clientExternalId"`
        : Prisma.empty;
    await tx.$executeRaw(
      Prisma.sql`UPDATE ${table} e SET "externalId" = ${`${AWAY}unknown:`}::text || e."id" || ':' || e."externalId" ${customer}
        WHERE e."integrationId" = ${integrationId} AND e."rawData"->${MARKS}->>'company' IS NULL AND ${cameInSql}`,
    );
  }
}

/**
 * Settles whose records are whose, in the transaction that connects it: those
 * here already stay with the company before, and its own earlier ones return.
 */
export async function changeCompany(
  tx: Pick<Prisma.TransactionClient, "$executeRaw">,
  integration: { id: string; provider: string },
  before: string | null,
  now: string | null,
): Promise<void> {
  await nameCompany(tx, integration.id, before);
  if (before === null && integration.provider === "QUICKBOOKS") {
    await putAwayUnnamed(tx, integration.id);
  }
  await settleCompany(tx, integration.id, now);
}
