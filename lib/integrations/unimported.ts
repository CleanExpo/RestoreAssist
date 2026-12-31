/**
 * Synced records that are not in RestoreAssist yet, a page at a time. A record
 * whose imported copy was since deleted counts as not imported, because
 * importing it again makes a new one. So does one linked to a copy this import
 * cannot reach: the import routes ask the same question.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { ownRecords } from "@/lib/auth/own-records";
import { importable } from "@/lib/integrations/synced-marks";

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
 * others are imported between two pages.
 */
export async function unimportedPage(
  kind: keyof typeof TABLES,
  integration: { id: string; workspaceId?: string | null },
  own: Awaited<ReturnType<typeof ownRecords>>,
  {
    after,
    take,
    search = "",
    status = "",
  }: { after: string | null; take: number; search?: string; status?: string },
): Promise<{ ids: string[]; total: number; version: string; hasMore: boolean; next: string | null }> {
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
  const where = Prisma.sql`${from} e WHERE e."integrationId" = ${integration.id}
    AND NOT EXISTS (
      SELECT 1 FROM ${copy} l
      WHERE l."id" = e.${link} AND l."userId" = ${own.userId}
        AND l."workspaceId" IS NOT DISTINCT FROM ${integration.workspaceId ?? null} ${left}
    ) AND ${importable} ${found} ${inStatus}`;
  const next = after ? Prisma.sql`AND e."id" > ${after}` : Prisma.empty;
  const [rows, [{ total, version }]] = await Promise.all([
    prisma.$queryRaw<Array<{ id: string }>>(
      Prisma.sql`SELECT e."id" FROM ${where} ${next} ORDER BY e."id" LIMIT ${take + 1}`,
    ),
    prisma.$queryRaw<Array<{ total: number; version: string }>>(
      Prisma.sql`SELECT COUNT(*)::int AS "total", md5(COALESCE(string_agg(e."id", ',' ORDER BY e."id"), '')) AS "version" FROM ${where}`,
    ),
  ]);
  const page = rows.slice(0, take);
  const hasMore = rows.length > take;
  return {
    ids: page.map((row) => row.id),
    total,
    // Another one as soon as any record joins or leaves the list.
    version,
    hasMore,
    next: hasMore ? (page.at(-1)?.id ?? null) : null,
  };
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
