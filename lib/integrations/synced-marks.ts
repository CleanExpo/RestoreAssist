/**
 * What RestoreAssist itself notes on a synced record, kept in the stored
 * answer under a key no provider uses, and never sent to a page.
 */
import { Prisma } from "@prisma/client";

const MARKS = "_restoreAssist";

export interface SyncedMarks {
  /** A complete list from the other system no longer had it. */
  gone?: boolean;
  /** The client its report was given by a sync or an import, not by a person. */
  linkedTo?: string | null;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

export function readMarks(rawData: unknown): SyncedMarks {
  const marks = isObject(rawData) ? rawData[MARKS] : null;
  if (!isObject(marks)) return {};
  return {
    gone: marks.gone === true,
    linkedTo: typeof marks.linkedTo === "string" ? marks.linkedTo : null,
  };
}

/** A fresh answer means the record is there again, so only the link carries on. */
export function keepLinkMark(
  rawData: Record<string, unknown> | undefined,
  before: unknown,
): Prisma.InputJsonValue {
  const { linkedTo } = readMarks(before);
  const fresh = Object.fromEntries(
    Object.entries(rawData ?? {}).filter(([key]) => key !== MARKS),
  );
  return {
    ...fresh,
    ...(linkedTo ? { [MARKS]: { linkedTo } } : {}),
  } as Prisma.InputJsonValue;
}

/** Records written here when RestoreAssist sends one out. Nothing to import. */
const SENT_OUT = ["ra-account:", "ra-customer:", "ra-job:"];

export const isSentOut = (externalId: string) =>
  SENT_OUT.some((prefix) => externalId.startsWith(prefix));

export const cameIn = {
  NOT: { OR: SENT_OUT.map((prefix) => ({ externalId: { startsWith: prefix } })) },
};

/** The same two questions in SQL, of the row called `e`. */
export const importable = Prisma.sql`NOT (${Prisma.join(
  SENT_OUT.map((prefix) => Prisma.sql`starts_with(e."externalId", ${prefix})`),
  " OR ",
)}) AND COALESCE(e."rawData"->${MARKS}->>'gone', '') <> 'true'`;

const withMark = (mark: Prisma.Sql) =>
  Prisma.sql`(CASE WHEN jsonb_typeof("rawData") = 'object' THEN "rawData" ELSE '{}'::jsonb END)
    || jsonb_build_object(${MARKS}::text, COALESCE("rawData"->${MARKS}, '{}'::jsonb) || ${mark})`;

/** These reports have this client because of their synced jobs. */
export async function markLinked(
  tx: Prisma.TransactionClient,
  integrationId: string,
  reportIds: string[],
  clientId: string | null,
): Promise<void> {
  if (reportIds.length === 0) return;
  await tx.$executeRaw(
    Prisma.sql`UPDATE "ExternalJob" SET "rawData" = ${withMark(Prisma.sql`jsonb_build_object('linkedTo', ${clientId}::text)`)} WHERE "integrationId" = ${integrationId} AND "claimId" IN (${Prisma.join(reportIds)})`,
  );
}

const TABLE = {
  clients: Prisma.sql`"ExternalClient"`,
  jobs: Prisma.sql`"ExternalJob"`,
};

/**
 * Notes what a complete list no longer had. Only ever after the whole list was
 * read. One saved since the reading began, such as by a webhook, is left alone.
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
    Prisma.sql`UPDATE ${TABLE[table]} e SET "rawData" = ${withMark(Prisma.sql`'{"gone": true}'::jsonb`)}
      WHERE e."integrationId" = ${integrationId} AND e."lastSyncedAt" < ${readFrom}
        AND NOT (e."externalId" = ANY(${listed}::text[])) AND ${importable}
        AND (${Prisma.join(kinds.map((kind) => Prisma.sql`starts_with(e."externalId", ${kind})`), " OR ")})`,
  );
}
