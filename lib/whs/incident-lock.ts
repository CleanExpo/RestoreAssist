/**
 * RA-8808: puts incident writes and claim steps on one job in a single queue.
 *
 * A claim step checks for unresolved incidents, then moves the claim. Without
 * a shared lock, an incident saved between the two is missed and the claim
 * moves on with a live hazard. Every WHSIncident write that can change what
 * holds a claim, and every claim step that reads incidents, takes this lock
 * first in its transaction. It is released when that transaction ends.
 */
import type { Prisma } from "@prisma/client";

export async function lockInspectionIncidents(
  tx: Prisma.TransactionClient,
  ...inspectionIds: Array<string | null | undefined>
): Promise<void> {
  // Sorted, so two moves between the same two jobs cannot deadlock.
  const ids = [
    ...new Set(inspectionIds.filter((id): id is string => Boolean(id))),
  ].sort();
  for (const id of ids) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`whs-incident:${id}`}, 0))`;
  }
}
