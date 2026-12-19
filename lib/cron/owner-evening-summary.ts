import { prisma } from "@/lib/prisma";
import type { CronJobResult } from "./runner";
import { escapeHtml } from "@/lib/email";
import { sendTransactionalEmail } from "@/lib/email/send-transactional";
import { auDateKey } from "@/lib/pulse/au-date";
import { buildOwnerSummary } from "@/lib/owner-summary/build";
import { loadOwnerSummaryJobs } from "@/lib/owner-summary/load";

/** Bound one run; owners beyond this are picked up by the next run's catch-up. */
export const MAX_WORKSPACES_PER_RUN = 200;

/**
 * Owner evening summary email (founder, 17/12/2026). Opt-in per workspace
 * (Workspace.ownerSummaryEmailEnabled, default false). Text only: no AI or
 * voice call runs here, so no client key is spent by the cron. The spoken
 * version is played on demand from the dashboard on the owner's own key.
 *
 * One email per workspace per AU calendar day (idempotency key carries the
 * date); runCronJob also refuses a second run in the same daily slot.
 */
export async function runOwnerEveningSummary(now = new Date()): Promise<CronJobResult> {
  const dateKey = auDateKey(now);
  const workspaces = await prisma.workspace.findMany({
    where: { ownerSummaryEmailEnabled: true },
    take: MAX_WORKSPACES_PER_RUN,
    select: { id: true, owner: { select: { id: true, email: true, role: true } } },
  });

  let sent = 0;
  let skipped = 0;
  let failed = 0;
  for (const ws of workspaces) {
    const email = ws.owner?.email;
    if (!email) {
      skipped++;
      continue;
    }
    try {
      const jobs = await loadOwnerSummaryJobs({ user: { id: ws.owner.id, role: ws.owner.role } });
      if (!jobs) {
        skipped++;
        continue;
      }
      const summary = buildOwnerSummary(jobs, now);
      const result = await sendTransactionalEmail({
        to: email,
        subject: `Tonight's summary: ${summary.openJobs} open jobs`,
        html: `<p>${escapeHtml(summary.script)}</p>`,
        text: summary.script,
        idempotencyKey: `owner-summary:${ws.id}:${dateKey}`,
      });
      if (result.error) failed++;
      else sent++;
    } catch (err) {
      // Rule 7: log internally, never the address; one owner's failure does not stop the rest.
      console.error("[owner-evening-summary] workspace failed", {
        workspaceId: ws.id,
        errorName: err instanceof Error ? err.name : "UnknownError",
      });
      failed++;
    }
  }

  return { itemsProcessed: sent, metadata: { workspaces: workspaces.length, sent, skipped, failed } };
}
