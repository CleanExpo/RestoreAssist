import type { PrismaClient } from "@prisma/client";
import { EmailDeliveryPending } from "@/lib/email-delivery-ledger";
import { reportError } from "@/lib/observability";
import {
  deliverTrialMail,
  sendThroughProvider,
  type SendMail,
} from "./delivery";
import { trialEmail, type EmailContext } from "./emails";
import { finalWeekEnd, whatIsDue, type Due } from "./policy";
import { factsOf, onTrial, trialRecords, type TrialRecord } from "./records";

/**
 * The daily run of the Founding Trial programme. For each business on its trial
 * it works out the one thing due today (policy.ts) and does it. It never closes
 * a trial: a business silent past its extra week is marked ready, and the
 * founder decides on the Founding Trial page.
 */

const PAGE = 200;

export interface ProgrammeRunResult {
  checked: number;
  sent: number;
  failed: number;
  /** Businesses that became ready to close on this run. */
  newlyReady: number;
  /** Messages by notice or step, for the job log. No names or addresses. */
  byMessage: Record<string, number>;
}

export function emailContext(record: TrialRecord, now: Date): EmailContext {
  const { owner, timezone } = record.row.organization;
  return {
    enrolmentId: record.row.id,
    firstName: owner.name?.trim().split(/\s+/)[0] || "there",
    businessName: record.businessName,
    timezone,
    endsAt: owner.trialEndsAt ?? now,
    jobs: record.jobs,
    finalWeekUntil: record.row.finalWeekUntil ?? finalWeekEnd(now),
  };
}

const messageName = (due: Extract<Due, { kind: "end_notice" | "feedback" }>) =>
  due.kind === "end_notice" ? `end_${due.notice}` : due.step;

export async function runFoundingTrialProgramme(deps: {
  db: PrismaClient;
  now?: Date;
  dryRun?: boolean;
  send?: SendMail;
}): Promise<ProgrammeRunResult> {
  const { db, dryRun = false, send = sendThroughProvider } = deps;
  const now = deps.now ?? new Date();
  const result: ProgrammeRunResult = {
    checked: 0,
    sent: 0,
    failed: 0,
    newlyReady: 0,
    byMessage: {},
  };

  let after: string | undefined;
  for (;;) {
    const page = await trialRecords(db, { openOnly: true, after, take: PAGE });
    for (const record of page) {
      if (!onTrial(record.row.organization.owner, now)) continue;
      result.checked++;
      try {
        await handle(record);
      } catch (err) {
        // One business's failure never stops the others.
        result.failed++;
        if (!(err instanceof EmailDeliveryPending)) {
          reportError(err, {
            stage: "founding-trial.run",
            organizationId: record.row.organizationId,
          });
        }
      }
    }
    if (page.length < PAGE) return result;
    after = page[page.length - 1].row.id;
  }

  async function handle(record: TrialRecord): Promise<void> {
    const { row } = record;
    let due = whatIsDue(factsOf(record, now));

    if (due.kind === "back_in_touch") {
      if (!dryRun) await clearExtraWeek(db, row.id);
      row.finalWeekUntil = null;
      row.readyToCloseAt = null;
      due = whatIsDue(factsOf(record, now));
    }
    if (due.kind === "ready_to_close") {
      result.newlyReady++;
      if (!dryRun) {
        await db.foundingTrialEnrolment.update({
          where: { id: row.id },
          data: { readyToCloseAt: now },
          select: { id: true },
        });
      }
      return;
    }
    if (due.kind !== "end_notice" && due.kind !== "feedback") return;

    const name = messageName(due);
    const message = due;
    const key = due.key;
    if (!dryRun) {
      const attempt = (secondAttempt: boolean) =>
        deliverTrialMail({
          enrolmentId: row.id,
          key,
          secondAttempt,
          mail: {
            ...trialEmail(message, emailContext(record, now)),
            to: row.organization.owner.email,
            organizationId: row.organizationId,
          },
          send,
        });
      const isRetry = record.history.retry.has(key);
      try {
        await attempt(isRetry);
      } catch (err) {
        // Every other notice can use its second attempt tomorrow. The last
        // chance has no tomorrow.
        const lastChance = due.kind === "end_notice" && due.notice === 1;
        if (isRetry || !lastChance || !(err instanceof EmailDeliveryPending))
          throw err;
        await attempt(true);
      }
      // Only after the provider accepted it: the extra week never starts, and so
      // never runs out, on an email the business was not sent.
      if (due.kind === "feedback" && due.step === "final_week") {
        await db.foundingTrialEnrolment.update({
          where: { id: row.id },
          data: { finalWeekUntil: finalWeekEnd(now) },
          select: { id: true },
        });
      }
    }
    result.sent++;
    result.byMessage[name] = (result.byMessage[name] ?? 0) + 1;
  }
}

/** Feedback arrived, or the founder heard from them: the extra week is over. */
export async function clearExtraWeek(
  db: Pick<PrismaClient, "foundingTrialEnrolment">,
  enrolmentId: string,
): Promise<void> {
  await db.foundingTrialEnrolment.updateMany({
    where: { id: enrolmentId, closedAt: null },
    data: { finalWeekUntil: null, readyToCloseAt: null },
  });
}
