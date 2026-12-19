/**
 * Ascora import writes that cannot cross a business (route-safety sweep).
 *
 * `AscoraJob.ascoraJobId` is unique across the whole table, and
 * `HistoricalJob` is unique on (source, externalId) with no tenant in the key.
 * A plain `upsert` keyed on those columns therefore updates whichever business
 * holds the row first: if two Ascora accounts return the same job id, the
 * second sync would overwrite the first business's totals and dates.
 *
 * Changing those unique keys needs a migration, and migrations are owner-gated
 * (RULES 29), so the guard lives here: update only a row the caller already
 * owns, create when there is none, and when the create hits the unique key the
 * row belongs to someone else, so skip it and say so. Never touch it.
 */

type Db = {
  ascoraJob: {
    updateMany: (args: unknown) => Promise<{ count: number }>;
    create: (args: unknown) => Promise<unknown>;
  };
  historicalJob: {
    updateMany: (args: unknown) => Promise<{ count: number }>;
    create: (args: unknown) => Promise<unknown>;
  };
};

export type OwnedUpsertResult = "written" | "foreign";

function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "P2002"
  );
}

export async function upsertOwnedAscoraJob(
  db: Db,
  args: {
    integrationId: string;
    ascoraJobId: string;
    create: Record<string, unknown>;
    update: Record<string, unknown>;
  },
): Promise<OwnedUpsertResult> {
  const { integrationId, ascoraJobId } = args;
  const updated = await db.ascoraJob.updateMany({
    where: { ascoraJobId, integrationId },
    data: args.update,
  });
  if (updated.count > 0) return "written";
  try {
    await db.ascoraJob.create({
      data: { ...args.create, integrationId, ascoraJobId },
    });
    return "written";
  } catch (err) {
    if (isUniqueViolation(err)) return "foreign";
    throw err;
  }
}

export async function upsertOwnedHistoricalJob(
  db: Db,
  args: {
    tenantId: string;
    source: string;
    externalId: string;
    create: Record<string, unknown>;
    update: Record<string, unknown>;
  },
): Promise<OwnedUpsertResult> {
  const { tenantId, source, externalId } = args;
  const updated = await db.historicalJob.updateMany({
    where: { source, externalId, tenantId },
    data: args.update,
  });
  if (updated.count > 0) return "written";
  try {
    await db.historicalJob.create({
      data: { ...args.create, tenantId, source, externalId },
    });
    return "written";
  } catch (err) {
    if (isUniqueViolation(err)) return "foreign";
    throw err;
  }
}
