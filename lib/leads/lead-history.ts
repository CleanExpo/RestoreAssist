/**
 * RA-8011 Slice C: a lead's stage history, newest first. Read only (contract
 * check B11); the one writer of history rows is updateLead in lead-service.ts.
 *
 * The lead must be in the caller's read reach: an absent lead and one that is
 * not theirs get the same 404, and no history is read for either. A move made
 * by a platform support operator is returned with `changedBy: null` and
 * `viaPlatformOperator: true`, so a tenant sees "RestoreAssist support",
 * never the operator's name. Rows carry stages, times and the staff member's
 * id and name only: never a summary, notes or reason.
 *
 * Order: `changedAt`, then `id`. The from/to chain is the authority on order
 * when two moves share a millisecond (named limit L-C1-3).
 */
import { prisma } from "@/lib/prisma";
import { isPlatformReach, resolveLeadReach, type SessionLike } from "@/lib/auth/assert-tenancy";
import type { LeadDto } from "./lead-dto";
import { parseLeadId } from "./lead-input";
import {
  leadNotFound,
  logOperator,
  reachFailure,
  storeFailure,
  type LeadOutcome,
} from "./lead-service";

export type LeadStageHistoryItem = {
  fromStage: LeadDto["stage"];
  toStage: LeadDto["stage"];
  changedAt: string;
  changedBy: { id: string; name: string | null } | null;
  viaPlatformOperator: boolean;
};

/** The most rows one request returns. */
export const LEAD_HISTORY_MAX = 100;

export async function listLeadStageHistory(
  session: SessionLike | null,
  id: string,
): Promise<LeadOutcome<{ history: LeadStageHistoryItem[] }>> {
  const reach = await resolveLeadReach(session);
  if (!reach.ok) return reachFailure(reach);
  const leadId = parseLeadId(id);
  if (!leadId) return leadNotFound();

  let rows;
  try {
    const lead = await prisma.lead.findFirst({
      where: { AND: [{ id: leadId }, reach.data] },
      select: { id: true },
    });
    if (!lead) return leadNotFound();
    rows = await prisma.leadStageHistory.findMany({
      where: { leadId },
      select: {
        fromStage: true,
        toStage: true,
        changedAt: true,
        viaPlatformOperator: true,
        changedBy: { select: { id: true, name: true } },
      },
      orderBy: [{ changedAt: "desc" }, { id: "desc" }],
      take: LEAD_HISTORY_MAX,
    });
  } catch (err) {
    return storeFailure(err, "history-read");
  }

  if (isPlatformReach(reach)) {
    logOperator("read", { userId: session?.user?.id ?? "", leadId, action: "history" });
  }
  return {
    ok: true,
    data: {
      history: rows.map((row) => ({
        fromStage: row.fromStage,
        toStage: row.toStage,
        changedAt: row.changedAt.toISOString(),
        changedBy:
          row.viaPlatformOperator || !row.changedBy
            ? null
            : { id: row.changedBy.id, name: row.changedBy.name },
        viaPlatformOperator: row.viaPlatformOperator,
      })),
    },
  };
}
