/**
 * Synced records that are not in RestoreAssist yet, a page at a time. A record
 * whose imported copy was since deleted counts as not imported, because
 * importing it again makes a new one. So does one linked to a copy this import
 * cannot reach: the import routes ask the same question.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { ownRecords } from "@/lib/auth/own-records";
import { importable, importSourceOf } from "@/lib/integrations/synced-marks";

const TABLES = {
  clients: {
    from: Prisma.sql`"ExternalClient"`,
    searched: [Prisma.sql`"name"`, Prisma.sql`"email"`],
    copy: Prisma.sql`"Client"`,
    link: Prisma.sql`"contactId"`,
  },
  jobs: {
    from: Prisma.sql`"ExternalJob"`,
    searched: [Prisma.sql`"title"`, Prisma.sql`"address"`, Prisma.sql`"description"`],
    copy: Prisma.sql`"Report"`,
    link: Prisma.sql`"claimId"`,
  },
};

/**
 * Where a page ended: the record's own id, which a sync never changes. By name,
 * one renamed between two pages could move to a page already shown. null when
 * the text is not such a place.
 */
export function readPlace(text: string): string | null {
  return /^[A-Za-z0-9_-]{1,64}$/.test(text) ? text : null;
}

/**
 * The records after `after`. Counting rows to skip would pass over some when
 * others are imported between two pages. `connection` is the one they are from,
 * another each time it is connected.
 */
export async function unimportedPage<Row>(
  kind: keyof typeof TABLES,
  integrationId: string,
  own: Awaited<ReturnType<typeof ownRecords>>,
  {
    after,
    take,
    search = "",
    status = "",
  }: { after: string | null; take: number; search?: string; status?: string },
  /** The records themselves, read as they were when the page was. */
  read: (tx: Prisma.TransactionClient, ids: string[]) => Promise<Row[]>,
): Promise<{
  rows: Row[];
  total: number;
  version: string;
  hasMore: boolean;
  next: string | null;
  connection: string;
}> {
  const { from, searched, copy, link } = TABLES[kind];
  const like = `%${search.replace(/[\\%_]/g, "\\$&")}%`;
  const found = search
    ? Prisma.sql`AND (${Prisma.join(searched.map((column) => Prisma.sql`e.${column} ILIKE ${like}`), " OR ")})`
    : Prisma.empty;
  const inStatus =
    status && kind === "jobs" ? Prisma.sql`AND e."status" = ${status}` : Prisma.empty;
  // `ownRecords`, in SQL.
  const left = own.NOT
    ? Prisma.sql`AND NOT (l."createdAt" >= ${own.NOT.createdAt.gte} AND l."createdAt" < ${own.NOT.createdAt.lt})`
    : Prisma.empty;
  const next = after ? Prisma.sql`AND e."id" > ${after}` : Prisma.empty;
  // One moment for all of it: a version of another moment would pass off this
  // page as part of a list it is not on, and another connection's as this one's.
  return prisma.$transaction(
    async (tx) => {
      const integration = await tx.integration.findUniqueOrThrow({
        where: { id: integrationId },
        select: {
          provider: true,
          status: true,
          config: true,
          workspaceId: true,
          tenantId: true,
          realmId: true,
          companyId: true,
        },
      });
      const source = importSourceOf(integration, "");
      const where = Prisma.sql`${from} e WHERE e."integrationId" = ${integrationId}
        AND NOT EXISTS (
          SELECT 1 FROM ${copy} l
          WHERE l."id" = e.${link} AND l."userId" = ${own.userId}
            AND l."workspaceId" IS NOT DISTINCT FROM ${integration.workspaceId} ${left}
        ) AND ${importable(source)} ${found} ${inStatus}`;
      const listed = await tx.$queryRaw<Array<{ id: string }>>(
        Prisma.sql`SELECT e."id" FROM ${where} ${next} ORDER BY e."id" LIMIT ${take + 1}`,
      );
      const [{ total, version }] = await tx.$queryRaw<Array<{ total: number; version: string }>>(
        Prisma.sql`SELECT COUNT(*)::int AS "total", md5(COALESCE(string_agg(e."id", ',' ORDER BY e."id"), '')) AS "version" FROM ${where}`,
      );
      const page = listed.slice(0, take).map((row) => row.id);
      const hasMore = listed.length > take;
      return {
        rows: await read(tx, page),
        total,
        // Another one as soon as any record joins or leaves the list.
        version,
        hasMore,
        next: hasMore ? (page.at(-1) ?? null) : null,
        connection: source.connection.id ?? "",
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

/**
 * Which of these the import would find here. A copy deleted since, or one it
 * cannot reach, can be imported again.
 */
export async function stillHere(
  userId: string,
  workspaceId: string | null | undefined,
  kind: "report" | "client",
  ids: Array<string | null>,
): Promise<(id: string | null) => string | null> {
  const linked = ids.filter((id): id is string => id !== null);
  if (linked.length === 0) return () => null;
  const query = {
    where: {
      ...(await ownRecords(userId)),
      workspaceId: workspaceId ?? null,
      id: { in: linked },
    },
    select: { id: true },
    take: linked.length,
  };
  const rows =
    kind === "report"
      ? await prisma.report.findMany(query)
      : await prisma.client.findMany(query);
  const here = new Set(rows.map((row) => row.id));
  return (id) => (id && here.has(id) ? id : null);
}
