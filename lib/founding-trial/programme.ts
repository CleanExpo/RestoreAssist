import type { Prisma, PrismaClient } from "@prisma/client";
import { EmailDeliveryPending } from "@/lib/email-delivery-ledger";
import { EmailDeliveryNotAttempted, EmailDeliveryWithdrawn } from "@/lib/email-delivery-errors";
import { reportError } from "@/lib/observability";
import {
  deliverTrialMail,
  sendThroughProvider,
  type SendMail,
} from "./delivery";
import { trialEmail, type EmailContext } from "./emails";
import { finalWeekEnd, whatIsDue, type Due } from "./policy";
import {
  factsOf,
  finalWeekUntilOf,
  lockBusiness,
  onTrial,
  silentSinceOf,
  trialRecords,
  type TrialRecord,
} from "./records";

/**
 * The daily run of the Founding Trial programme. For each business on its trial
 * it works out the one thing due today (policy.ts) and does it. It never closes
 * a trial: a business silent past its extra week is marked ready, and the
 * founder decides on the Founding Trial page.
 */

const PAGE = 200;
/** No new business is started after this, inside the route's 300 seconds. */
const RUN_FOR_MS = 220_000;

export interface ProgrammeRunResult {
  checked: number;
  sent: number;
  failed: number;
  /** Stopped early. The next run carries on: what was sent is not due again. */
  outOfTime: boolean;
  /** Email is not set up at all, so nothing can be sent to anyone. */
  mailUnavailable: boolean;
  /** Businesses that became ready to close on this run. */
  newlyReady: number;
  /** Messages by notice or step, for the job log. No names or addresses. */
  byMessage: Record<string, number>;
}

export function emailContext(record: TrialRecord, now: Date): EmailContext {
  const { owner, timezone } = record.row.organization;
  return {
    trial: { enrolmentId: record.row.id, startedAt: record.row.startedAt },
    firstName: owner.name?.trim().split(/\s+/)[0] || "there",
    businessName: record.businessName,
    timezone,
    endsAt: owner.trialEndsAt ?? now,
    jobs: record.jobs,
    finalWeekUntil: finalWeekUntilOf(record) ?? finalWeekEnd(now),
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
  const clock = () => deps.now ?? new Date();
  const stopAt = Date.now() + RUN_FOR_MS;
  const result: ProgrammeRunResult = {
    checked: 0,
    sent: 0,
    failed: 0,
    outOfTime: false,
    mailUnavailable: false,
    newlyReady: 0,
    byMessage: {},
  };

  let after: string | undefined;
  for (;;) {
    const page = await trialRecords(db, { openOnly: true, after, take: PAGE });
    for (const record of page) {
      if (Date.now() >= stopAt) {
        result.outOfTime = true;
        return result;
      }
      if (!onTrial(record.row.organization.owner, clock())) continue;
      result.checked++;
      try {
        await handle(record);
      } catch (err) {
        // One business's failure never stops the others.
        result.failed++;
        if (err instanceof EmailDeliveryNotAttempted) result.mailUnavailable = true;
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

  async function handle(listed: TrialRecord): Promise<void> {
    if (whatIsDue(factsOf(listed, clock())).kind === "nothing") return;
    // The list was read a while ago. Look again before acting on it: they may
    // have paid, given feedback or been closed since.
    const [record] = await trialRecords(db, {
      openOnly: true,
      organizationId: listed.row.organizationId,
      take: 1,
    });
    const now = clock();
    if (!record || !onTrial(record.row.organization.owner, now)) return;
    const { row } = record;
    let due = whatIsDue(factsOf(record, now));

    if (due.kind === "back_in_touch") {
      if (!dryRun) await clearExtraWeek(db, row.id);
      row.finalWeekUntil = null;
      row.readyToCloseAt = null;
      due = whatIsDue(factsOf(record, now));
    }
    if (due.kind === "ready_to_close") {
      if (dryRun || (await saveIfStillSilent(db, record, { readyToCloseAt: now }))) result.newlyReady++;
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
          // The last look before it leaves: they may have just turned these off.
          send: async (mail) => {
            const wanted = await db.foundingTrialEnrolment.count({
              where: { id: row.id, emailsStoppedAt: null, closedAt: null },
            });
            if (!wanted) throw new EmailDeliveryWithdrawn("The business turned these emails off, or its trial closed");
            return send(mail);
          },
        });
      const isRetry = record.history.retry.has(key);
      try {
        await attempt(isRetry);
      } catch (err) {
        if (err instanceof EmailDeliveryWithdrawn) return;
        // Every other notice can use its second attempt tomorrow. The last
        // chance has no tomorrow. Never while another run is still sending it.
        const lastChance = due.kind === "end_notice" && due.notice === 1;
        const unknown = err instanceof EmailDeliveryPending && err.state === "AMBIGUOUS";
        if (isRetry || !lastChance || !unknown) throw err;
        await attempt(true);
      }
      // Only after the provider accepted it: the extra week never starts, and so
      // never runs out, on an email the business was not sent.
      if (due.kind === "feedback" && due.step === "final_week") {
        await saveIfStillSilent(db, record, { finalWeekUntil: finalWeekEnd(now) });
      }
    }
    result.sent++;
    result.byMessage[name] = (result.byMessage[name] ?? 0) + 1;
  }
}

/**
 * Moves a business a step toward closing, unless it gave feedback, turned the
 * emails off, was given more time or was closed since `record` was read.
 */
export async function saveIfStillSilent(
  db: PrismaClient,
  record: TrialRecord,
  data: Prisma.FoundingTrialEnrolmentUpdateInput,
): Promise<boolean> {
  const { organizationId } = record.row;
  return db.$transaction(async (tx) => {
    await lockBusiness(tx, organizationId);
    const [current] = await trialRecords(tx, { openOnly: true, organizationId, take: 1 });
    if (
      !current ||
      current.row.emailsStoppedAt ||
      silentSinceOf(current).getTime() !== silentSinceOf(record).getTime() ||
      current.row.finalWeekUntil?.getTime() !== record.row.finalWeekUntil?.getTime()
    ) {
      return false;
    }
    await tx.foundingTrialEnrolment.update({ where: { id: record.row.id }, data, select: { id: true } });
    return true;
  });
}

/** Feedback arrived, or the founder heard from them: the extra week is over. */
export async function clearExtraWeek(
  db: Pick<Prisma.TransactionClient, "foundingTrialEnrolment">,
  enrolmentId: string,
): Promise<void> {
  await db.foundingTrialEnrolment.updateMany({
    where: { id: enrolmentId, closedAt: null },
    data: { finalWeekUntil: null, readyToCloseAt: null },
  });
}
