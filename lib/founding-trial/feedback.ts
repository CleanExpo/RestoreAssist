import type { Prisma, PrismaClient } from "@prisma/client";
import { FOUNDING_TRIAL_DECISION_EVENT } from "@/lib/security-audit";
import { FEEDBACK_TEXT_MAX, TRIAL_FEEDBACK_PAGE, UNUSED_TEXT, findAnswer } from "./answers";
import { noteTrial } from "./planning";
import { clearExtraWeek } from "./programme";
import { reportError } from "@/lib/observability";
import { addressMark, type LinkRef, type TrialRef } from "./feedback-link";
import { lockBusiness, lockUser, saveEmailChoice, trialKey } from "./records";

export type RecordedFeedback =
  | { ok: true; feedbackId: string; repeat: boolean }
  | { ok: false; reason: "empty" | "not_enrolled" | "earlier_trial" | "earlier_address" };

const REPEAT_WINDOW_MS = 10 * 60 * 1000;

/** Trimmed, and null when nothing is left: a row of spaces is not an answer. */
const said = (text: unknown, max: number) =>
  typeof text === "string" ? text.trim().slice(0, max).trimEnd() || null : null;

/**
 * Feedback given inside the app. `organizationIds` are the businesses its author
 * is linked to. With two, they have not said which they mean, so it is put down
 * to neither and neither's inbox shows it. The trial programme still hears it
 * (noteTrial), so a trial business is not chased for silence.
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
      rating: Number.isInteger(rating) && typeof rating === "number" && rating >= 1 && rating <= 5 ? rating : null,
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
  answering = false,
): Promise<{ id: string }> {
  const made = await tx.feedback.create({
    data,
    select: { id: true, rating: true, whatDoing: true, whatHappened: true, createdAt: true },
  });
  await noteTrial(tx, made, organizationIds, answering);
  return made;
}

/**
 * One business's weekly feedback, from the emailed link or typed in by the
 * founder after a phone call. Stored as ordinary Feedback from the owner, so it
 * shows wherever feedback already does. `startedAt`: the trial the emailed link was
 * sent in, or the founder's page was showing. It must still be the one running.
 * `sentTo`: the address the emailed link went to. It must still be the owner's.
 */
export async function recordTrialFeedback(
  db: PrismaClient,
  input: { enrolmentId: string; startedAt?: Date; sentTo?: string; answer: unknown; text: unknown; now?: Date },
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
    // A new trial may have been granted while this waited. The clock is read
    // here too, so an answer never looks older than the trial it is about.
    const current = await tx.foundingTrialEnrolment.findUnique({
      where: { id: enrolment.id },
      select: { startedAt: true, organization: { select: { owner: { select: { email: true } } } } },
    });
    if (current?.startedAt.getTime() !== enrolment.startedAt.getTime()) {
      return { ok: false, reason: "earlier_trial" };
    }
    if (input.sentTo !== undefined && input.sentTo !== addressMark(current.organization.owner.email)) {
      return { ok: false, reason: "earlier_address" };
    }
    const now = input.now ?? new Date();
    // A double tap on a slow connection is one answer, even at the same moment.
    // The same words in a new trial are a new answer, or it would look silent.
    const same = await tx.feedback.findFirst({
      where: {
        ...data,
        createdAt: { gte: new Date(now.getTime() - REPEAT_WINDOW_MS) },
        planningTicket: { is: { trials: { has: trialKey(enrolment.id, enrolment.startedAt) } } },
      },
      select: { id: true },
    });
    if (same) return { ok: true, feedbackId: same.id, repeat: true };

    const made = await store(tx, [enrolment.organizationId], { ...data, createdAt: now }, true);
    await clearExtraWeek(tx, enrolment.id);
    return { ok: true, feedbackId: made.id, repeat: false };
  });
}

/** Far more than anyone owns. */
const MOST_BUSINESSES = 200;

/** Every trial held by the owner of this enrolment's business, newest first. */
const ownersTrials = (db: Prisma.TransactionClient | PrismaClient, ownerId: string) =>
  db.foundingTrialEnrolment.findMany({
    where: { organization: { ownerId } },
    orderBy: { startedAt: "desc" },
    take: MOST_BUSINESSES,
    select: { id: true, startedAt: true },
  });

const ownerOf = (db: Prisma.TransactionClient | PrismaClient, enrolmentId: string) =>
  db.organization.findFirst({
    where: { foundingTrial: { is: { id: enrolmentId } } },
    select: { id: true, ownerId: true, owner: { select: { email: true } } },
  });

const isNewest = (trial: TrialRef, theirs: Array<{ id: string; startedAt: Date }>) =>
  theirs[0]?.id === trial.enrolmentId && theirs[0].startedAt.getTime() === trial.startedAt.getTime();

/**
 * Whether a link may turn the emails on again: it comes from its owner's latest
 * trial, at whichever business, and went to the address they use now.
 */
export async function mayTurnOn(db: Prisma.TransactionClient | PrismaClient, link: LinkRef): Promise<boolean> {
  const owner = await ownerOf(db, link.enrolmentId);
  return (
    !!owner &&
    link.sentTo === addressMark(owner.owner.email) &&
    isNewest(link, await ownersTrials(db, owner.ownerId))
  );
}

/**
 * The link at the foot of every programme email. It speaks for the owner, so it
 * covers each of their businesses, whichever holds the trial now. Any link stops
 * the emails, whatever else goes wrong. Only one that mayTurnOn starts them again,
 * so an old email cannot undo a later choice; returns false when it is refused.
 */
export async function setTrialEmails(
  db: PrismaClient,
  trial: LinkRef,
  on: boolean,
  now: Date = new Date(),
): Promise<boolean> {
  const saved = await db.$transaction(async (tx) => {
    const owner = await ownerOf(tx, trial.enrolmentId);
    if (!owner) return null;
    // All their businesses, then the owner: the order a grant takes them in. So
    // a trial moving to another of them is wholly before this or after it, and
    // the daily run moves none of them along meanwhile.
    const businesses = await tx.organization.findMany({
      where: { ownerId: owner.ownerId },
      orderBy: { id: "asc" },
      take: MOST_BUSINESSES,
      select: { id: true },
    });
    for (const { id } of businesses) await lockBusiness(tx, id);
    await lockUser(tx, owner.ownerId);
    if (on && !(await mayTurnOn(tx, trial))) return null;
    // On record with what staff do, see applyFounderDecision. Only a change: asking
    // again to stop is kept as the date on the trial.
    const changes = await tx.foundingTrialEnrolment.count({
      where: { organization: { ownerId: owner.ownerId }, emailsStoppedAt: on ? { not: null } : null },
    });
    const record: Prisma.SecurityEventCreateInput = {
      eventType: FOUNDING_TRIAL_DECISION_EVENT,
      userId: owner.ownerId,
      createdAt: now,
      details: JSON.stringify({
        organizationId: owner.id,
        decision: on ? "emails_on" : "emails_off",
        askedBy: "email_link",
        sentTo: trial.sentTo,
      }),
    };
    if (on && changes > 0) await tx.securityEvent.create({ data: record, select: { id: true } });
    await saveEmailChoice(tx, owner.ownerId, on, now);
    return { stopped: on || changes === 0 ? null : record };
  });
  if (!saved) return false;
  // After the stop is saved, so that a record that cannot be written never keeps
  // the emails on. Turning them on is the other way round: no record, no change.
  if (saved.stopped) {
    const write = () => db.securityEvent.create({ data: saved.stopped!, select: { id: true } });
    await write()
      .catch(write)
      .catch((err) => reportError(err, { stage: "founding-trial.stop-record" }));
  }
  return true;
}
