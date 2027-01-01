import type { Prisma } from "@prisma/client";
import type { ActivationEventName } from "@/lib/analytics/track";

/**
 * A first-time event, saved with the work it is about in the caller's
 * transaction, for a write that may be stopped straight after it commits. Holds
 * a lock for the user until the commit, so two requests together record it
 * once. True when this call recorded it: pass it on with `mirrorToPostHog`
 * after the commit.
 */
export async function saveFirstEvent(
  tx: Prisma.TransactionClient,
  userId: string,
  eventName: ActivationEventName,
  properties: Prisma.InputJsonObject,
): Promise<boolean> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${eventName}:${userId}`}))`;
  const earlier = await tx.activationEvent.count({ where: { userId, eventName } });
  if (earlier > 0) return false;
  await tx.activationEvent.create({ data: { userId, eventName, properties } });
  return true;
}
