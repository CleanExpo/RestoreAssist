import type { Prisma, PrismaClient } from "@prisma/client";
import { FEEDBACK_TEXT_MAX, TRIAL_FEEDBACK_PAGE, UNUSED_TEXT, findAnswer } from "./answers";
import { oweToPlanning } from "./planning";
import { clearExtraWeek } from "./programme";
import { lockBusiness } from "./records";

export type RecordedFeedback =
  | { ok: true; feedbackId: string; repeat: boolean }
  | { ok: false; reason: "empty" | "not_enrolled" | "earlier_trial" };

const REPEAT_WINDOW_MS = 10 * 60 * 1000;

/** Trimmed, and null when nothing is left: a row of spaces is not an answer. */
const said = (text: unknown, max: number) =>
  typeof text === "string" ? text.trim().slice(0, max).trimEnd() || null : null;

/**
 * Feedback given inside the app. `organizationIds` are the businesses its author
 * is linked to. With two, they have not said which they mean, so it is put down
 * to neither; the trial programme still hears it (HEARD_FROM_BUSINESS).
 */
export async function saveAppFeedback(
  db: PrismaClient,
  input: {
    userId: string;
    organizationIds: string[];
    rating: unknown;
    whatDoing: unknown;
    whatHappened: unknown;
    page: unknown;
    now?: Date;
  },
): Promise<{ id: string }> {
  const { userId, rating, page } = input;
  const organizationIds = [...new Set(input.organizationIds)];
  return db.$transaction(async (tx) => {
    // A trial being closed at this moment sees this, or happens after it. Only
    // trial businesses wait, and always in the same order, so none block each other.
    const trials = await tx.foundingTrialEnrolment.findMany({
      where: { organizationId: { in: organizationIds } },
      orderBy: { organizationId: "asc" },
      take: organizationIds.length,
      select: { organizationId: true },
    });
    for (const t of trials) await lockBusiness(tx, t.organizationId);
    return store(tx, organizationIds, {
      userId,
      organizationId: organizationIds.length === 1 ? organizationIds[0] : null,
      rating: typeof rating === "number" && rating >= 1 && rating <= 5 ? rating : null,
      whatDoing: said(input.whatDoing, 2000),
      whatHappened: said(input.whatHappened, 5000),
      page: typeof page === "string" ? page.slice(0, 500) : null,
      createdAt: input.now ?? new Date(),
    });
  });
}

async function store(
  tx: Prisma.TransactionClient,
  organizationIds: string[],
  data: Prisma.FeedbackUncheckedCreateInput,
): Promise<{ id: string }> {
  const made = await tx.feedback.create({
    data,
    select: { id: true, rating: true, whatDoing: true, whatHappened: true, createdAt: true },
  });
  await oweToPlanning(tx, made, organizationIds);
  return made;
}

/**
 * One business's weekly feedback, from the emailed link or typed in by the
 * founder after a phone call. Stored as ordinary Feedback from the owner, so it
 * shows wherever feedback already does. `startedAt`: the trial an emailed link
 * was sent in, which must still be the one running.
 */
export async function recordTrialFeedback(
  db: PrismaClient,
  input: { enrolmentId: string; startedAt?: Date; answer: unknown; text: unknown; now?: Date },
): Promise<RecordedFeedback> {
  const answer = findAnswer(input.answer);
  const text = said(input.text, FEEDBACK_TEXT_MAX);
  if (!answer && !text) return { ok: false, reason: "empty" };

  const enrolment = await db.foundingTrialEnrolment.findUnique({
    where: { id: input.enrolmentId },
    select: { id: true, startedAt: true, organizationId: true, organization: { select: { ownerId: true } } },
  });
  if (!enrolment) return { ok: false, reason: "not_enrolled" };
  if (input.startedAt && input.startedAt.getTime() !== enrolment.startedAt.getTime()) {
    return { ok: false, reason: "earlier_trial" };
  }

  const now = input.now ?? new Date();
  const data = {
    userId: enrolment.organization.ownerId,
    organizationId: enrolment.organizationId,
    rating: answer?.rating ?? null,
    whatDoing: answer?.value === "unused" ? UNUSED_TEXT : null,
    whatHappened: text,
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

    const made = await store(tx, [enrolment.organizationId], { ...data, createdAt: now });
    await clearExtraWeek(tx, enrolment.id);
    return { ok: true, feedbackId: made.id, repeat: false };
  });
}

/**
 * The link at the foot of every programme email. It speaks for the owner, so it
 * covers each of their businesses, whichever holds the trial now. Turning them
 * back on starts the silence count again: the quiet was asked for.
 */
export async function setTrialEmails(
  db: PrismaClient,
  enrolmentId: string,
  on: boolean,
  now: Date = new Date(),
): Promise<void> {
  await db.$transaction(async (tx) => {
    const theirs = await tx.foundingTrialEnrolment.findMany({
      where: { organization: { owner: { ownedOrganizations: { some: { foundingTrial: { is: { id: enrolmentId } } } } } } },
      orderBy: { organizationId: "asc" },
      take: 100,
      select: { id: true, organizationId: true },
    });
    // The daily run moves a trial along under the same lock.
    for (const t of theirs) await lockBusiness(tx, t.organizationId);
    await tx.foundingTrialEnrolment.updateMany({
      where: { id: { in: theirs.map((t) => t.id) }, emailsStoppedAt: on ? { not: null } : null },
      data: {
        emailsStoppedAt: on ? null : now,
        ...(on ? { silenceResetAt: now } : {}),
        finalWeekUntil: null,
        readyToCloseAt: null,
      },
    });
  });
}
