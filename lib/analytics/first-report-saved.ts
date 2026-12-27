/**
 * RA-7622 — the one writer of the `first_report_saved` activation event.
 *
 * "Activated" on Admin → Business counts distinct users with this event, so
 * every path that persists a user's first real, user-authored report calls
 * this once, AFTER the write has succeeded. Sample, demo, seed and copied
 * reports never call it.
 *
 * First-time only. Never blocks or fails the caller: `isFirstTime` returns
 * false on error and `track` is fire-and-forget (RA-1246 contract).
 */

import { Prisma } from "@prisma/client";
import { track, isFirstTime } from "@/lib/analytics/track";

const EVENT = "first_report_saved";

export async function recordFirstReportSaved(
  userId: string,
  properties: Record<string, unknown>,
): Promise<void> {
  if (await isFirstTime(userId, EVENT)) {
    track(userId, EVENT, properties).catch(() => {});
  }
}

/**
 * The same event, saved with the report in the caller's transaction, for a
 * write that may be stopped straight after it commits. Holds a lock for the
 * user until the commit, so two requests together record it once. True when
 * this call recorded it: pass it on with `mirrorToPostHog` after the commit.
 */
export async function saveFirstReportEvent(
  tx: Prisma.TransactionClient,
  userId: string,
  properties: Prisma.InputJsonObject,
): Promise<boolean> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${EVENT}:${userId}`}))`;
  const earlier = await tx.activationEvent.count({
    where: { userId, eventName: EVENT },
  });
  if (earlier > 0) return false;
  await tx.activationEvent.create({
    data: { userId, eventName: EVENT, properties },
  });
  return true;
}
