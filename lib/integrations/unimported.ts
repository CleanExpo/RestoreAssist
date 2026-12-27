/**
 * Synced records that are not in RestoreAssist yet, a page at a time. A record
 * whose imported copy was since deleted counts as not imported, because
 * importing it again makes a new one.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

const TABLES = {
  clients: {
    from: Prisma.sql`"ExternalClient"`,
    name: Prisma.sql`"name"`,
    missing: Prisma.sql`NOT EXISTS (SELECT 1 FROM "Client" l WHERE l."id" = e."contactId")`,
  },
  jobs: {
    from: Prisma.sql`"ExternalJob"`,
    name: Prisma.sql`"title"`,
    missing: Prisma.sql`NOT EXISTS (SELECT 1 FROM "Report" l WHERE l."id" = e."claimId")`,
  },
};

/**
 * The records after the one with the id `after`, by name. Counting rows to skip
 * would pass over some when others are imported between two pages.
 */
export async function unimportedPage(
  kind: keyof typeof TABLES,
  integrationId: string,
  { after, take }: { after: string | null; take: number },
): Promise<{ ids: string[]; total: number; hasMore: boolean }> {
  const { from, name, missing } = TABLES[kind];
  const size = Math.max(take || 0, 1);
  const where = Prisma.sql`${from} e WHERE e."integrationId" = ${integrationId} AND ${missing}`;
  const next = after
    ? Prisma.sql`AND (e.${name}, e."id") > (SELECT c.${name}, c."id" FROM ${from} c WHERE c."id" = ${after} AND c."integrationId" = ${integrationId})`
    : Prisma.empty;
  const [rows, [{ total }]] = await Promise.all([
    prisma.$queryRaw<Array<{ id: string }>>(
      Prisma.sql`SELECT e."id" FROM ${where} ${next} ORDER BY e.${name}, e."id" LIMIT ${size + 1}`,
    ),
    prisma.$queryRaw<Array<{ total: number }>>(
      Prisma.sql`SELECT COUNT(*)::int AS "total" FROM ${where}`,
    ),
  ]);
  return {
    ids: rows.slice(0, size).map((row) => row.id),
    total,
    hasMore: rows.length > size,
  };
}
