/**
 * RA-7622 — the one writer of the `first_report_saved` activation event.
 *
 * "Activated" on Admin → Business counts distinct users with this event, so
 * every path that persists a user's first real, user-authored report calls
 * this once, AFTER the write has succeeded. Sample, demo, seed and copied
 * reports never call it.
 *
 * First-time only, by the same lock on every path, so a report saved by hand
 * and one brought in at the same moment record it once. `recordFirstReportSaved`
 * never blocks or fails the caller (RA-1246 contract).
 */

import type { Prisma } from "@prisma/client";
import { mirrorToPostHog } from "@/lib/analytics/track";
import { saveFirstEvent } from "@/lib/analytics/first-event";
import { recordFirstReportCreated } from "@/lib/analytics/record-signup-funnel";
import { prisma } from "@/lib/prisma";

const EVENT = "first_report_saved";

export async function recordFirstReportSaved(
  userId: string,
  properties: Prisma.InputJsonObject,
): Promise<void> {
  try {
    const first = await prisma.$transaction((tx) =>
      saveFirstReportEvent(tx, userId, properties),
    );
    if (first) {
      mirrorToPostHog(userId, EVENT, properties);
      recordFirstReportCreated(userId).catch(() => {});
    }
  } catch (error) {
    console.error("[analytics] first report event was not saved:", error);
  }
}

/** The same event, saved with the report in the caller's transaction. */
export const saveFirstReportEvent = (
  tx: Prisma.TransactionClient,
  userId: string,
  properties: Prisma.InputJsonObject,
): Promise<boolean> => saveFirstEvent(tx, userId, EVENT, properties);
