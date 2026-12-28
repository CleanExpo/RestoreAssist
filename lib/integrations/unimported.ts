/**
 * Synced records that are not in RestoreAssist yet, a page at a time. A record
 * whose imported copy was since deleted counts as not imported, because
 * importing it again makes a new one. So does one linked to a copy this import
 * cannot reach: the import routes ask the same question.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import type { ownRecords } from "@/lib/auth/own-records";

const TABLES = {
  clients: {
    from: Prisma.sql`"ExternalClient"`,
    name: Prisma.sql`"name"`,
    copy: Prisma.sql`"Client"`,
    link: Prisma.sql`"contactId"`,
  },
  jobs: {
    from: Prisma.sql`"ExternalJob"`,
    name: Prisma.sql`"title"`,
    copy: Prisma.sql`"Report"`,
    link: Prisma.sql`"claimId"`,
  },
};

/** Where a page ended: the name it had then, so a rename moves nothing else. */
interface Place {
  name: string;
  id: string;
}

const writePlace = ({ name, id }: Place) =>
  Buffer.from(JSON.stringify([name, id])).toString("base64url");

/** null when the text is not a place this module wrote. */
export function readPlace(text: string): Place | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(text, "base64url").toString());
    if (!Array.isArray(value) || value.length !== 2) return null;
    const [name, id] = value;
    // The database cannot hold a zero byte, and fails on one.
    return typeof name === "string" && typeof id === "string" && !`${name}${id}`.includes("\0")
      ? { name, id }
      : null;
  } catch {
    return null;
  }
}

/**
 * The records after `after`, by name. Counting rows to skip would pass over
 * some when others are imported between two pages.
 */
export async function unimportedPage(
  kind: keyof typeof TABLES,
  integration: { id: string; workspaceId?: string | null },
  own: Awaited<ReturnType<typeof ownRecords>>,
  { after, take }: { after: Place | null; take: number },
): Promise<{ ids: string[]; total: number; hasMore: boolean; next: string | null }> {
  const { from, name, copy, link } = TABLES[kind];
  // `ownRecords`, in SQL.
  const left = own.NOT
    ? Prisma.sql`AND NOT (l."createdAt" >= ${own.NOT.createdAt.gte} AND l."createdAt" < ${own.NOT.createdAt.lt})`
    : Prisma.empty;
  const where = Prisma.sql`${from} e WHERE e."integrationId" = ${integration.id}
    AND NOT EXISTS (
      SELECT 1 FROM ${copy} l
      WHERE l."id" = e.${link} AND l."userId" = ${own.userId}
        AND l."workspaceId" IS NOT DISTINCT FROM ${integration.workspaceId ?? null} ${left}
    )`;
  const next = after
    ? Prisma.sql`AND (e.${name}, e."id") > (${after.name}, ${after.id})`
    : Prisma.empty;
  const [rows, [{ total }]] = await Promise.all([
    prisma.$queryRaw<Place[]>(
      Prisma.sql`SELECT e."id", e.${name} AS "name" FROM ${where} ${next} ORDER BY e.${name}, e."id" LIMIT ${take + 1}`,
    ),
    prisma.$queryRaw<Array<{ total: number }>>(
      Prisma.sql`SELECT COUNT(*)::int AS "total" FROM ${where}`,
    ),
  ]);
  const page = rows.slice(0, take);
  const last = page.at(-1);
  const hasMore = rows.length > take;
  return {
    ids: page.map((row) => row.id),
    total,
    hasMore,
    next: hasMore && last ? writePlace(last) : null,
  };
}
