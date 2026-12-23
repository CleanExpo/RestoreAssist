import type { PrismaClient } from "@prisma/client";
import { FEEDBACK_TEXT_MAX, TRIAL_FEEDBACK_PAGE, UNUSED_TEXT, findAnswer } from "./answers";
import { clearExtraWeek } from "./programme";
import { lockBusiness } from "./records";

export type RecordedFeedback =
  | { ok: true; feedbackId: string; repeat: boolean }
  | { ok: false; reason: "empty" | "not_enrolled" };

const REPEAT_WINDOW_MS = 10 * 60 * 1000;

/**
 * One business's weekly feedback, from the emailed link or typed in by the
 * founder after a phone call. Stored as ordinary Feedback from the owner, so it
 * shows wherever feedback already does.
 */
export async function recordTrialFeedback(
  db: PrismaClient,
  input: { enrolmentId: string; answer: unknown; text: unknown; now?: Date },
): Promise<RecordedFeedback> {
  const answer = findAnswer(input.answer);
  const text =
    typeof input.text === "string" ? input.text.trim().slice(0, FEEDBACK_TEXT_MAX) : "";
  if (!answer && !text) return { ok: false, reason: "empty" };

  const enrolment = await db.foundingTrialEnrolment.findUnique({
    where: { id: input.enrolmentId },
    select: { id: true, organizationId: true, organization: { select: { ownerId: true } } },
  });
  if (!enrolment) return { ok: false, reason: "not_enrolled" };

  const now = input.now ?? new Date();
  const data = {
    userId: enrolment.organization.ownerId,
    organizationId: enrolment.organizationId,
    rating: answer?.rating ?? null,
    whatDoing: answer?.value === "unused" ? UNUSED_TEXT : null,
    whatHappened: text || null,
    page: TRIAL_FEEDBACK_PAGE,
  };
  return db.$transaction(async (tx) => {
    await lockBusiness(tx, enrolment.organizationId);
    // A double tap on a slow connection is one answer, even at the same moment.
    const same = await tx.feedback.findFirst({
      where: { ...data, createdAt: { gte: new Date(now.getTime() - REPEAT_WINDOW_MS) } },
      select: { id: true },
    });
    if (same) return { ok: true, feedbackId: same.id, repeat: true };

    const made = await tx.feedback.create({
      data: { ...data, createdAt: now },
      select: { id: true },
    });
    await clearExtraWeek(tx, enrolment.id);
    return { ok: true, feedbackId: made.id, repeat: false };
  });
}

/**
 * The link at the foot of every programme email. Turning them back on starts the
 * silence count again: the quiet was asked for.
 */
export async function setTrialEmails(
  db: PrismaClient,
  enrolmentId: string,
  on: boolean,
  now: Date = new Date(),
): Promise<void> {
  await db.foundingTrialEnrolment.updateMany({
    where: { id: enrolmentId, emailsStoppedAt: on ? { not: null } : null },
    data: {
      emailsStoppedAt: on ? null : now,
      ...(on ? { silenceResetAt: now } : {}),
      finalWeekUntil: null,
      readyToCloseAt: null,
    },
  });
}
