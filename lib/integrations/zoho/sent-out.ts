/** Deals RestoreAssist sent to Zoho. They are in here already. */
import { Prisma } from "@prisma/client";
import { lockSyncedJob } from "@/lib/clients/keep-client-details";
import { readConnection } from "@/lib/integrations/connection";
import { markOurs } from "@/lib/integrations/synced-marks";

interface Deal {
  externalId: string;
  description?: string | null;
}

/** The job named at the end of a deal: see `dealSource`. */
const sourceOf = ({ description }: Deal) =>
  /(?:^|\n)RestoreAssist job ([A-Za-z0-9_-]+)\s*$/.exec(description ?? "")?.[1];

/**
 * Which of these were sent from a job that is still here: by Zoho's id for
 * them, or by what the deal says while that id is still on its way back. A copy
 * somebody made of a deal says the same, and is not the one that was sent.
 * `listed` is every deal Zoho has, when these are only some of them.
 */
export async function sentOutDeals(
  db: Pick<Prisma.TransactionClient, "$queryRaw" | "inspection">,
  integrationId: string,
  userId: string,
  deals: Deal[],
  listed: ReadonlySet<string> = new Set(deals.map(({ externalId }) => externalId)),
): Promise<Set<string>> {
  const candidates = deals.filter(({ externalId }) => externalId.startsWith("deal:"));
  if (candidates.length === 0) return new Set();
  const rows = await db.$queryRaw<
    Array<{
      id: string;
      zohoId: string;
      lastSyncedAt: Date;
      config: string | null;
      /** When the deal it was sent as was last read, unless it is gone. */
      readAt: Date | null;
    }>
  >(
    Prisma.sql`SELECT i."id", j."rawData"->>'zohoId' AS "zohoId", j."lastSyncedAt", c."config", d."lastSyncedAt" AS "readAt" FROM "ExternalJob" j
      JOIN "Integration" c ON c."id" = j."integrationId"
      JOIN "Inspection" i ON i."id" = substr(j."externalId", length('ra-job:') + 1)
      LEFT JOIN "ExternalJob" d ON d."integrationId" = j."integrationId"
        AND d."externalId" = 'deal:' || (j."rawData"->>'zohoId')
        AND COALESCE(d."rawData"->'_restoreAssist'->>'gone', '') <> 'true'
      WHERE j."integrationId" = ${integrationId} AND starts_with(j."externalId", 'ra-job:')
        AND j."rawData"->>'zohoId' IS NOT NULL`,
  );
  const known = new Set(rows.map(({ zohoId }) => `deal:${zohoId}`));
  // Sent since Zoho was connected, or still in this Zoho under the number it got
  // before, so its one deal there is known.
  const { since } = readConnection(rows[0]?.config);
  const answered = new Set(
    rows
      .filter(
        ({ zohoId, lastSyncedAt, readAt }) =>
          !since ||
          lastSyncedAt >= since ||
          listed.has(`deal:${zohoId}`) ||
          (readAt !== null && readAt >= since),
      )
      .map(({ id }) => id),
  );
  const sent = new Set(candidates.map((deal) => deal.externalId).filter((id) => known.has(id)));
  const named = new Map(
    candidates.flatMap((deal) => {
      const from = sourceOf(deal);
      return from && !answered.has(from) && !sent.has(deal.externalId) ? [[deal.externalId, from] as const] : [];
    }),
  );
  if (named.size > 0) {
    const ids = [...new Set(named.values())];
    const here = new Set(
      (
        await db.inspection.findMany({
          where: { id: { in: ids }, userId },
          select: { id: true },
          take: ids.length,
        })
      ).map(({ id }) => id),
    );
    for (const [externalId, from] of named) if (here.has(from)) sent.add(externalId);
  }
  return sent;
}

/** Notes a job was sent, and that the deal, if a sync had it first, is it. */
export async function rememberSentDeal(
  tx: Prisma.TransactionClient,
  integrationId: string,
  job: { id: string; address: string; status: string; description?: string | null },
  zohoId: string,
  lastSyncedAt: Date,
): Promise<void> {
  // An import of the deal is either done by now or sees this.
  await lockSyncedJob(tx, integrationId, `deal:${zohoId}`);
  const externalId = `ra-job:${job.id}`;
  const details = {
    title: job.address,
    status: job.status,
    description: job.description,
    rawData: { zohoId },
    lastSyncedAt,
  };
  await tx.externalJob.upsert({
    where: { integrationId_externalId: { integrationId, externalId } },
    create: { integrationId, externalId, ...details },
    update: details,
  });
  await markOurs(tx, integrationId, `deal:${zohoId}`);
}
