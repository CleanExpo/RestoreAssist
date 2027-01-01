/**
 * What RestoreAssist itself notes on a synced record, kept in the stored
 * answer under a key no provider uses, and never sent to a page.
 */
import { Prisma } from "@prisma/client";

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

/** Why this one is not to be imported, or null when it may be. */
export function notImportable(rawData: unknown, providerName: string): string | null {
  const { gone, stale, ours } = readMarks(rawData);
  if (gone) return `No longer in ${providerName}, so it was not imported. Sync again if it should be`;
  if (stale) return `It changed in ${providerName} and the last sync could not read it. Sync again, then retry`;
  if (ours) return "RestoreAssist sent this one there, so it is here already";
  return null;
}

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

/** The same questions as `cameIn` and `notImportable` in SQL, of the row called `e`. */
export const importable = Prisma.sql`${cameInSql} AND NOT COALESCE(jsonb_exists_any(e."rawData"->${MARKS}, ARRAY['gone', 'stale', 'ours']), false)`;

const withMark = (mark: Prisma.Sql) =>
  Prisma.sql`(CASE WHEN jsonb_typeof("rawData") = 'object' THEN "rawData" ELSE '{}'::jsonb END)
    || jsonb_build_object(${MARKS}::text, COALESCE("rawData"->${MARKS}, '{}'::jsonb) || ${mark})`;

/** The database holds no id with a zero byte, and fails when asked about one. */
const storable = (ids: string[]) => ids.filter((id) => !id.includes("\0"));

const TABLE = {
  clients: Prisma.sql`"ExternalClient"`,
  jobs: Prisma.sql`"ExternalJob"`,
};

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
      WHERE e."integrationId" = ${integrationId} AND e."lastSyncedAt" < ${readFrom}
        AND NOT (e."externalId" = ANY(${storable(listed)}::text[])) AND ${cameInSql}
        AND (${Prisma.join(kinds.map((kind) => Prisma.sql`starts_with(e."externalId", ${kind})`), " OR ")})`,
  );
}

/** Notes what was read but could not be kept, so its old details are not used. */
export async function markStale(
  db: Pick<Prisma.TransactionClient, "$executeRaw">,
  table: keyof typeof TABLE,
  integrationId: string,
  unread: string[],
  readFrom: Date,
): Promise<void> {
  if (unread.length === 0) return;
  await db.$executeRaw(
    Prisma.sql`UPDATE ${TABLE[table]} e SET "rawData" = ${withMark(Prisma.sql`'{"stale": true}'::jsonb`)}
      WHERE e."integrationId" = ${integrationId} AND e."lastSyncedAt" < ${readFrom}
        AND e."externalId" = ANY(${storable(unread)}::text[])`,
  );
}

/** The connection is for another company now, so nothing more is kept for it. */
export class ConnectionChangedError extends Error {
  /** How far a sync had come. */
  kept?: { saved: number; failed: string[] };
  constructor() {
    super("The connection changed while this was running. Nothing more was saved. Try again");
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

/** Keeps the connection on this company until the transaction ends. */
export async function holdCompany(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  integrationId: string,
  company: string | null,
): Promise<void> {
  const [now] = await tx.$queryRaw<
    Array<{ provider: string; tenantId: string | null; realmId: string | null; companyId: string | null }>
  >(
    Prisma.sql`SELECT "provider"::text, "tenantId", "realmId", "companyId" FROM "Integration" WHERE "id" = ${integrationId} FOR SHARE`,
  );
  if (!now || companyOf(now) !== company) throw new ConnectionChangedError();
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
  tx: Prisma.TransactionClient,
  integrationId: string,
  company: string | null,
): Promise<void> {
  await holdCompany(tx, integrationId, company);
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
