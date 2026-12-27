/**
 * Synced records that are not in RestoreAssist yet, a page at a time. A record
 * whose imported copy was since deleted counts as not imported, because
 * importing it again makes a new one.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

const TABLES = {
  clients: Prisma.sql`"ExternalClient" e WHERE NOT EXISTS (SELECT 1 FROM "Client" l WHERE l."id" = e."contactId")`,
  jobs: Prisma.sql`"ExternalJob" e WHERE NOT EXISTS (SELECT 1 FROM "Report" l WHERE l."id" = e."claimId")`,
};
const ORDER = {
  clients: Prisma.sql`e."name", e."id"`,
  jobs: Prisma.sql`e."title", e."id"`,
};

export async function unimportedPage(
  kind: keyof typeof TABLES,
  integrationId: string,
  { skip, take }: { skip: number; take: number },
): Promise<{ ids: string[]; total: number }> {
  const where = Prisma.sql`${TABLES[kind]} AND e."integrationId" = ${integrationId}`;
  const [rows, [{ total }]] = await Promise.all([
    prisma.$queryRaw<Array<{ id: string }>>(
      Prisma.sql`SELECT e."id" FROM ${where} ORDER BY ${ORDER[kind]} LIMIT ${Math.max(take || 0, 0)} OFFSET ${Math.max(skip || 0, 0)}`,
    ),
    prisma.$queryRaw<Array<{ total: number }>>(
      Prisma.sql`SELECT COUNT(*)::int AS "total" FROM ${where}`,
    ),
  ]);
  return { ids: rows.map((row) => row.id), total };
}
